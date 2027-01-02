import { execFile, fork, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer } from "node:net";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { checkoutWallpaperWords, observeWallpaperFrame, observeWallpaperMotion, writeWallpaperTestImage } from "./native-wallpaper-observation.mjs";
import { assertNoNativeModuleError, collectHostResources, collectRuntimeFailureDiagnostics, isSimulatorStartupTimeout, isUiRunnerAccessibilityStartupFailure,
  computerPhases, computerScreenshots, computerVerified, offlineCreationScenarios, offlineCreationVerified,
  partnerWallpaperScreenshots, partnerWallpaperVerified,
  groupPhotoPhases, groupPhotoScreenshots, groupPhotoVerified, locateInstalledSimulatorApplication, locateSimulatorApplicationProcess,
  groupHtmlPhases, groupHtmlScreenshots, groupHtmlVerified,
  workspaceHtmlPhases, workspaceHtmlScreenshots, workspaceHtmlVerified,
  pairedDraftPhases, pairedDraftScreenshots, pairedDraftVerified,
  privateInputPhases, privateInputReceipt, privateInputScreenshots, privateInputVerified, readSharedLoginQr,
  projectIconChanges, readUiTestSummary, recoverSimulatorApplicationLaunch, terminalScreenshots, terminalVerified,
  simulatorApplicationLookupLabels, simulatorProcessLookupLabels, stopOwnedMetroGroup, stopOwnedPdfFixtureProcess } from "./mobile-ios-runtime-diagnostics.mjs";

const exec = promisify(execFile);
const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const startupDiagnosticsOnly = process.argv.length === 3 && process.argv[2] === "--startup-diagnostics";
const sdkRuntime = process.env.JOKO_IOS_SDK_RUNTIME ?? 'relay';
if (!['relay', 'iroh-native', 'http-connect-native'].includes(sdkRuntime)) throw new Error('Unknown selected Mobile UI-test runtime.');
const verifyWorkspacePdf = !startupDiagnosticsOnly && sdkRuntime === "relay" && process.env.JOKO_IOS_WORKSPACE_PDF === "1";
const verifyNarrowPartnerDirectory = process.env.JOKO_IOS_NARROW_DIRECTORY === "1";
if (verifyNarrowPartnerDirectory && !verifyWorkspacePdf) throw new Error("The narrow Partner directory check requires the paired relay app.");
const abort = new AbortController();
const observationStartedAt = Date.now();
// Cold boot, two app observations and XCTest share this deadline. The relay
// run also includes the real pairing and PDF selection/copy operations.
const observationBudgetMs = (startupDiagnosticsOnly ? 4 : verifyWorkspacePdf ? 45 : 31) * 60_000;
const observationDeadlineAt = observationStartedAt + observationBudgetMs;
// An Intel startup has recovered the exact installed App almost 150 seconds
// after installation began. Allow the original installer to finish first.
const simulatorInstallTimeoutMs = 180_000;
// Under hosted runner pressure SpringBoard can take more than two minutes to start the installed app.
const simulatorLaunchTimeoutMs = 180_000;
const simulatorPhotoImportTimeoutMs = 150_000;
// A cold Intel runner can finish the real Debug graph after four minutes.
const metroBundleTimeoutMs = 300_000;
const observationDeadlineError = new Error("iOS startup and UI operation deadline exceeded.");
const deadline = setTimeout(() => abort.abort(observationDeadlineError), observationBudgetMs);
const stop = () => abort.abort(new Error("iOS startup observation was cancelled."));
process.once("SIGINT", stop); process.once("SIGTERM", stop);
let evidence, udid, deviceName, bundleId, executable, installedExecutable, metro, metroClosed = false;
let preInputApplication;
let pdfPairingFormActive = false;
let uiProbeClosed;
let stage = "preconditions";
const startupCommandReceipts = [];
const hostResourceSnapshots = [];
const startupCommandLabels = new Set(["list-ios-runtimes", "list-device-types", "list-available-devices",
  "create-owned-simulator", "boot-owned-simulator", "wait-owned-boot", "set-light-appearance",
  "install-owned-application", "launch-owned-application", "retry-launch-owned-application", "capture-simulator-springboard",
  ...Object.values(simulatorApplicationLookupLabels).flatMap(label => [label, `retry-${label}`]),
  "capture-pre-appearance-framebuffer", "retry-pre-appearance-framebuffer", "read-initial-appearance", "read-final-appearance", "compile-screen-observer",
  ...Object.values(simulatorProcessLookupLabels),
  "ocr-first-launch-frame", "ocr-reopened-frame", "launch-owned-photo-library", "import-owned-wallpaper-photo"]);

function save(name, value) { writeFileSync(join(evidence, name), JSON.stringify(value, null, 2) + "\n"); }
async function recordHostResources(phase) {
  hostResourceSnapshots.push({ phase, elapsedMs: Date.now() - observationStartedAt, ...await collectHostResources() });
  save("runtime-host-resources.json", { snapshots: hostResourceSnapshots });
}
async function command(binary, args, { timeout = 30_000, cleanup = false, startupLabel } = {}) {
  if (startupLabel !== undefined && !startupCommandLabels.has(startupLabel)) throw new Error("Unknown Simulator startup observation label.");
  const started = performance.now();
  const receipt = startupLabel === undefined ? undefined : { step: startupLabel, result: "running", timeoutMs: timeout };
  const record = () => {
    if (receipt === undefined) return;
    receipt.elapsedMs = Math.round(performance.now() - started);
    receipt.cancelled = !cleanup && abort.signal.aborted;
    save("startup-command-receipts.json", { commands: startupCommandReceipts });
  };
  const byteLength = value => typeof value === "string" || Buffer.isBuffer(value) ? Buffer.byteLength(value) : 0;
  if (receipt !== undefined) { startupCommandReceipts.push(receipt); record(); }
  try {
    const value = await exec(binary, args, { cwd: root, timeout, maxBuffer: 4 * 1024 * 1024,
      signal: cleanup ? undefined : abort.signal, windowsHide: true });
    if (receipt !== undefined) Object.assign(receipt, { result: "passed", exitCode: 0, signal: null, killed: false,
      stdoutBytes: byteLength(value.stdout), stderrBytes: byteLength(value.stderr) });
    return value.stdout.trim();
  } catch (error) {
    if (receipt !== undefined) {
      const errorCodes = ["ENOENT", "EACCES", "ETIMEDOUT", "ABORT_ERR", "ERR_CHILD_PROCESS_STDIO_MAXBUFFER"];
      const signals = ["SIGTERM", "SIGKILL", "SIGINT", "SIGABRT", "SIGSEGV", "SIGHUP"];
      Object.assign(receipt, { result: "failed", exitCode: Number.isInteger(error.code) ? error.code : null,
        errorCode: errorCodes.includes(error.code) ? error.code : null,
        signal: signals.includes(error.signal) ? error.signal : null, killed: error.killed === true,
        stdoutBytes: byteLength(error.stdout), stderrBytes: byteLength(error.stderr) });
      throw new Error(`Simulator startup step '${startupLabel}' failed; see startup-command-receipts.json.`);
    }
    throw error;
  } finally { record(); }
}
function sim(...args) { return command("xcrun", ["simctl", ...args]); }
async function installOwnedApplication(app) {
  const owner = { udid, bundleId, deviceName };
  const installation = { installerCommandSucceeded: false, installerTimedOut: false,
    noSecondInstallIssued: true, installedExecutableVerified: false };
  try {
    await command("xcrun", ["simctl", "install", udid, app],
      { timeout: simulatorInstallTimeoutMs, startupLabel: "install-owned-application" });
    installation.installerCommandSucceeded = true;
  } catch (error) {
    const receipt = startupCommandReceipts.at(-1);
    if (abort.signal.aborted || !owner.udid || !owner.bundleId || !owner.deviceName?.startsWith("joko-ci-")
      || udid !== owner.udid || bundleId !== owner.bundleId || deviceName !== owner.deviceName
      || !isSimulatorStartupTimeout(receipt, "install-owned-application", simulatorInstallTimeoutMs)) throw error;
    installation.installerTimedOut = true;
    save("installation-state.json", installation);
  }
  // A killed host RPC leaves the installation uncertain. Query the original
  // device and application before verifying the installed executable.
  return { container: await locateOwnedApplication(installation.installerTimedOut), installation };
}
async function locateOwnedApplication(afterInstallTimeout) {
  const owner = { simulatorUdid: udid, bundleId, deviceName };
  stage = afterInstallTimeout ? "timed-out installation identity lookup" : "installed application identity lookup";
  return locateInstalledSimulatorApplication({ owner, command, signal: abort.signal,
    phase: afterInstallTimeout ? "after-install-timeout" : "installed",
    getReceipt: () => startupCommandReceipts.at(-1),
    isCurrent: () => udid === owner.simulatorUdid && bundleId === owner.bundleId && deviceName === owner.deviceName,
    onRetry: () => { stage = `retry ${stage}`; } });
}
async function hashFile(path) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}
async function freePort() {
  const server = createServer();
  await new Promise((accept, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", accept); });
  const port = server.address().port;
  await new Promise((accept, reject) => server.close(error => error ? reject(error) : accept()));
  return port;
}
async function alive(pid) {
  try {
    const path = await command("/bin/ps", ["-ww", "-p", String(pid), "-o", "comm="]);
    return realpathSync(path) === installedExecutable;
  } catch { return false; }
}
function startMetro(port) {
  const cli = join(root, "apps/mobile/node_modules/expo/bin/cli");
  if (!existsSync(cli)) throw new Error("Install the matched checkout's Expo dependencies before starting Metro.");
  // Expo binds the literal localhost name. The readiness probe resolves which
  // loopback address the host actually serves before passing it to the app.
  metro = spawn(process.execPath, ["--dns-result-order=ipv4first", cli, "start", "--host", "localhost", "--port", String(port), "--max-workers", "2"], {
    cwd: join(root, "apps/mobile"), detached: true, stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, CI: "1", EXPO_NO_TELEMETRY: "1", NODE_ENV: "development" }
  });
  let bytes = 0;
  const record = chunk => {
    const remaining = 2 * 1024 * 1024 - bytes;
    if (remaining <= 0) return;
    const visible = Buffer.from(chunk).subarray(0, remaining); bytes += visible.length;
    appendFileSync(join(evidence, "metro.log"), visible);
  };
  metro.stdout.on("data", record); metro.stderr.on("data", record);
  metro.once("error", error => { record(Buffer.from(error.message)); metroClosed = true; });
  metro.once("close", () => { metroClosed = true; });
}
async function waitForMetro(port) {
  const origins = [`http://127.0.0.1:${port}`, `http://[::1]:${port}`];
  const startedAt = Date.now();
  const timeoutMs = 180_000;
  const until = startedAt + timeoutMs;
  let attempts = 0, lastProbes = [], readyOrigin = null;
  try {
    while (Date.now() < until) {
      abort.signal.throwIfAborted();
      if (metroClosed) throw new Error("The owned Metro process exited before it became ready; see metro.log.");
      attempts += 1;
      lastProbes = await Promise.all(origins.map(async origin => {
        try {
          const response = await fetch(`${origin}/status`, {
            redirect: "error", signal: AbortSignal.any([abort.signal, AbortSignal.timeout(3000)])
          });
          const body = (await response.text()).trim();
          return { origin, status: response.status, packagerRunning: response.ok && body === "packager-status:running" };
        } catch (error) {
          return { origin, error: error.name, code: error.cause?.code ?? null };
        }
      }));
      abort.signal.throwIfAborted();
      const ready = lastProbes.find(probe => probe.packagerRunning);
      if (ready !== undefined && !metroClosed) {
        readyOrigin = ready.origin;
        return readyOrigin;
      }
      await delay(1000, undefined, { signal: abort.signal });
    }
    throw new Error("The matched checkout's Metro server did not become ready.");
  } finally {
    save("metro-status.json", { origin: readyOrigin, ready: readyOrigin !== null, attempts,
      elapsedMs: Date.now() - startedAt, timeoutMs, nodeDnsResultOrder: "ipv4first", lastProbes });
  }
}

async function compileIosBundle(origin, appBundleId) {
  const bundleUrl = new URL("/.expo/.virtual-metro-entry.bundle", origin);
  bundleUrl.search = new URLSearchParams({
    platform: "ios", dev: "true", lazy: "true", minify: "false", inlineSourceMap: "false",
    modulesOnly: "false", runModule: "true", excludeSource: "true", sourcePaths: "url-server", app: appBundleId
  });
  const startedAt = performance.now();
  let phase = "waiting-for-headers";
  let status = null;
  let receivedBytes = 0;
  try {
    const bundle = await fetch(bundleUrl, { signal: AbortSignal.any([abort.signal, AbortSignal.timeout(metroBundleTimeoutMs)]) });
    status = bundle.status;
    phase = "response-headers";
    if (!bundle.ok || bundle.body === null) {
      await bundle.body?.cancel();
      throw new Error("Metro could not compile the actual iOS app entry.");
    }
    phase = "reading-body";
    await bundle.body.pipeTo(new WritableStream({ write(chunk) { receivedBytes += chunk.byteLength; } }));
    if (receivedBytes === 0) throw new Error("Metro returned an empty iOS app entry.");
    phase = "complete";
  } finally {
    save("metro-bundle.json", { phase, status, receivedBytes, timeoutMs: metroBundleTimeoutMs,
      elapsedMs: Math.round(performance.now() - startedAt) });
  }
}
async function observe(phase, pid, ocr) {
  // Cold framebuffer and OCR reads can time out while the owned app remains
  // alive. Use the existing phase budget for those read-only probes, retaining
  // every failed receipt and requiring the same two fresh product observations.
  const until = Date.now() + 180_000;
  let productSeenAt;
  const captures = [];
  while (Date.now() < until) {
    abort.signal.throwIfAborted();
    assertNoNativeModuleError(readFileSync(join(evidence, "metro.log"), "utf8"));
    if (metroClosed || !await alive(pid)) throw new Error(`${phase}: the actual app or its Metro server exited.`);
    const image = join(evidence, `${phase}.png`);
    // Every accepted observation must come from a fresh successful capture.
    try { unlinkSync(image); } catch (error) { if (error.code !== "ENOENT") throw error; }
    const started = Date.now();
    try {
      await command("xcrun", ["simctl", "io", udid, "screenshot", "--type=png", image],
        { timeout: Math.min(30_000, Math.max(1, until - Date.now())) });
      captures.push({ succeeded: true, elapsedMs: Date.now() - started });
      save(`${phase}-capture.json`, { captures });
    } catch (error) {
      const timedOut = error.killed === true && error.signal === "SIGTERM" && !abort.signal.aborted;
      captures.push({ succeeded: false, timedOut, killed: error.killed === true,
        exitCode: Number.isInteger(error.code) ? error.code : null,
        signal: error.signal === "SIGTERM" || error.signal === "SIGKILL" ? error.signal : null,
        elapsedMs: Date.now() - started });
      save(`${phase}-capture.json`, { captures });
      productSeenAt = undefined;
      if (!timedOut || Date.now() >= until || metroClosed || !await alive(pid)) throw error;
      continue;
    }
    const ocrLabel = phase === "first-launch" ? "ocr-first-launch-frame" : "ocr-reopened-frame";
    const ocrTimeout = Math.min(30_000, Math.max(1, until - Date.now()));
    let recognized;
    try {
      recognized = await command(ocr, [image], { timeout: ocrTimeout, startupLabel: ocrLabel });
    } catch (error) {
      const receipt = startupCommandReceipts.at(-1);
      productSeenAt = undefined;
      if (abort.signal.aborted || Date.now() >= until || metroClosed
        || receipt?.step !== ocrLabel || receipt.result !== "failed" || receipt.cancelled !== false
        || receipt.timeoutMs !== ocrTimeout || receipt.elapsedMs < receipt.timeoutMs
        || receipt.killed !== true || receipt.signal !== "SIGTERM"
        || receipt.exitCode !== null || receipt.errorCode !== null || !await alive(pid)) throw error;
      continue;
    }
    const screen = JSON.parse(recognized);
    save(`${phase}-screen.json`, screen);
    const text = screen.lines.map(line => line.text).join("\n");
    const blocked = /uncaught|unhandled js|no bundle url|could not connect|unable to resolve module|failed to load bundle|development server|connect to metro|runtime not ready|invariant violation|expo go|development build|would like to|don['’]t allow|find and connect to devices|while using the app/iu.test(text);
    const appVisible = /\bjoko\b/iu.test(text) && /\bnearby\b|saved nodes|add joko node/iu.test(text);
    if (appVisible && !blocked && Date.now() < until) {
      productSeenAt ??= Date.now();
      if (Date.now() - productSeenAt >= 3000) {
        if (metroClosed || !await alive(pid)) throw new Error(`${phase}: the observed app process or its Metro server did not remain alive.`);
        return { phase, pid, visibleProduct: "Joko connection page", screen: `${phase}.png`, text: `${phase}-screen.json`,
          checkedAt: new Date().toISOString(), processRetainedAfterObservation: true, consecutiveVisibleObservations: 2 };
      }
    } else productSeenAt = undefined;
    await delay(3000, undefined, { signal: abort.signal });
  }
  throw new Error(`${phase}: Joko's real connection page was not observed without a loader, error or permission overlay. See the screenshot and OCR; no GUI success is claimed.`);
}
async function launch(metroLocation, expectedHash) {
  const owner = { simulatorUdid: udid, bundleId, deviceName, installedExecutable };
  const isCurrent = () => !metroClosed && udid === owner.simulatorUdid && bundleId === owner.bundleId
    && deviceName === owner.deviceName && installedExecutable === owner.installedExecutable;
  const assertCurrent = () => {
    abort.signal.throwIfAborted();
    if (!owner.simulatorUdid || !owner.bundleId || !owner.installedExecutable || !owner.deviceName?.startsWith("joko-ci-") || !isCurrent()) {
      throw new Error("The owned Simulator application changed during launch.");
    }
  };
  const args = ["simctl", "launch", owner.simulatorUdid, owner.bundleId, "-RCT_jsLocation", metroLocation, "-RCT_packager_scheme", "http",
    "-AppleLanguages", "(en)", "-AppleLocale", "en_US"];
  const launchCommand = startupLabel => command("xcrun", args, { timeout: simulatorLaunchTimeoutMs, startupLabel });
  const verifyPid = async output => {
    assertCurrent();
    const escaped = owner.bundleId.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
    const matched = new RegExp(`^${escaped}:\\s+(\\d+)$`, "u").exec(output);
    if (!matched) throw new Error("simctl did not return the selected app's actual launch PID.");
    const pid = Number(matched[1]);
    if (!Number.isSafeInteger(pid) || pid < 2 || !await alive(pid)) throw new Error("The launch PID does not own the installed Joko executable.");
    assertCurrent();
    return pid;
  };
  assertCurrent();
  let output;
  try {
    output = await launchCommand("launch-owned-application");
  } catch (error) {
    if (!isSimulatorStartupTimeout(startupCommandReceipts.at(-1), "launch-owned-application", simulatorLaunchTimeoutMs)) throw error;
    const launchStage = stage;
    stage = "launch timeout process identity lookup";
    const pid = await recoverSimulatorApplicationLaunch({ assertCurrent, locateProcess: () => findOwnedApplicationProcess("launch-timeout-recovery"),
      verifyBeforeRetry: async () => {
        stage = "application identity lookup before relaunch";
        const container = await locateInstalledSimulatorApplication({ owner, command, signal: abort.signal, isCurrent,
          phase: "before-launch-retry", getReceipt: () => startupCommandReceipts.at(-1),
          onRetry: () => { stage = "retry application identity lookup before relaunch"; } });
        const installed = realpathSync(join(container, executable));
        if (installed !== owner.installedExecutable || await hashFile(installed) !== expectedHash) {
          throw new Error("The installed application changed before retrying launch.");
        }
        stage = "process identity lookup before relaunch";
      },
      launchAgain: async () => {
        stage = "same application launch retry";
        return verifyPid(await launchCommand("retry-launch-owned-application"));
      }
    });
    stage = launchStage;
    return pid;
  }
  return verifyPid(output);
}

async function findOwnedApplicationProcess(phase) {
  const owner = { udid, bundleId, deviceName, installedExecutable };
  const assertOwner = () => {
    abort.signal.throwIfAborted();
    if (!owner.udid || !owner.bundleId || !owner.installedExecutable || !owner.deviceName?.startsWith("joko-ci-")
      || udid !== owner.udid || bundleId !== owner.bundleId || deviceName !== owner.deviceName
      || installedExecutable !== owner.installedExecutable || metroClosed) {
      throw new Error("No unchanged owned Simulator application is available for the process query.");
    }
  };
  return locateSimulatorApplicationProcess({ owner, phase, command, assertCurrent: assertOwner, verifyExecutable: alive,
    getReceipt: () => startupCommandReceipts.at(-1),
    onRetry: () => delay(3_000, undefined, { signal: abort.signal }),
    saveReceipt: () => save("startup-command-receipts.json", { commands: startupCommandReceipts }) });
}

async function assertReopenedApplicationProcess(expectedPid, phase) {
  if (!Number.isSafeInteger(expectedPid) || expectedPid <= 1) throw new Error("The UI test has no verified reopened native process.");
  const pid = await findOwnedApplicationProcess(phase);
  const receipt = startupCommandReceipts.at(-1);
  receipt.processLookup.sameReopenedPid = pid === expectedPid;
  save("startup-command-receipts.json", { commands: startupCommandReceipts });
  if (pid !== expectedPid) throw new Error("The verified reopened application occurrence changed during UI testing.");
  return pid;
}

async function guiCommand(args, logName, timeout) {
  const started = Date.now(), log = join(evidence, logName);
  writeFileSync(log, "");
  const child = spawn("xcodebuild", ["-quiet", ...args], { cwd: root, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  let bytes = 0, timedOut = false, spawnError;
  const record = chunk => {
    const remaining = 4 * 1024 * 1024 - bytes;
    if (remaining > 0) { const bounded = chunk.subarray(0, remaining); appendFileSync(log, bounded); bytes += bounded.length; }
  };
  child.stdout.on("data", record); child.stderr.on("data", record);
  const kill = signal => { if (child.pid) { try { process.kill(-child.pid, signal); } catch (error) { if (error.code !== "ESRCH") throw error; } } };
  let hardStop;
  const stopChild = () => { kill("SIGTERM"); hardStop ??= setTimeout(() => kill("SIGKILL"), 5000); };
  const timer = setTimeout(() => { timedOut = true; stopChild(); }, timeout);
  abort.signal.addEventListener("abort", stopChild, { once: true });
  if (abort.signal.aborted) stopChild();
  child.once("error", error => { spawnError = error; });
  const receipt = await new Promise(accept => child.once("close", (code, signal) => accept({ exitCode: code, signal })));
  clearTimeout(timer); clearTimeout(hardStop); abort.signal.removeEventListener("abort", stopChild);
  save(logName.replace(/\.log$/u, "-receipt.json"), { ...receipt, elapsedMs: Date.now() - started, timedOut,
    cancelled: abort.signal.aborted, observationDeadlineReached: abort.signal.reason === observationDeadlineError,
    logTruncated: bytes === 4 * 1024 * 1024 });
  if (spawnError || receipt.exitCode !== 0 || timedOut || abort.signal.aborted) {
    kill("SIGKILL");
    abort.signal.throwIfAborted();
    const action = logName === "gui-build.log" ? "build" : "execution";
    const failure = timedOut ? `timed out after ${timeout} ms` : "failed";
    throw new Error(`Apple UI-test ${action} ${failure}. See ${logName} and its receipt.`);
  }
}

function readUiTestAttachment(screenshots, attachments, name, extensions, maxBytes) {
  const matches = attachments.filter(attachment => new RegExp(`^${name}(?:_[0-9]+_[A-Fa-f0-9-]{36})?(?:\\.(?:${extensions}))?$`, "u")
    .test(attachment.suggestedHumanReadableName ?? ""));
  if (matches.length === 0) return;
  if (matches.length !== 1 || !/^[A-Fa-f0-9-]{36}(?:\.(?:png|json|txt))?$/u.test(matches[0].exportedFileName ?? "")) {
    throw new Error("The UI-test attachment identity was ambiguous.");
  }
  const path = join(screenshots, matches[0].exportedFileName), stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size <= 0 || stat.size > maxBytes) {
    throw new Error("The UI-test attachment exceeded its file boundary.");
  }
  return readFileSync(path);
}

function exportFirstAddressFailure(screenshots, attachments, { requests, unexpectedRequests, steps, progress }) {
  if (requests !== 0 || unexpectedRequests !== 0 || steps.slice(4).some(step => step.screenshotExported)
    || !progress.some(item => item.checkpoint === "04-address-tapped")) return;
  const bytes = readUiTestAttachment(screenshots, attachments, "04-public-address-input-mismatch", "json|txt", 8 * 1024);
  if (bytes === undefined) return;
  const state = JSON.parse(bytes.toString("utf8"));
  const expected = "not-an-address";
  if (state.scope !== "fixed-public-connection-address-only" || state.expectedValue !== expected || state.expectedCharacters !== expected.length
    || !["focus", "replace"].includes(state.stage) || typeof state.hasFocus !== "boolean" || typeof state.keyboardPresent !== "boolean"
    || !(state.observedCharacters === null || Number.isSafeInteger(state.observedCharacters) && state.observedCharacters >= 0)) return;
  const observed = state.observedValue;
  const valueCategory = typeof observed !== "string" ? "unavailable" : observed === "" ? "empty"
    : observed === "http://192.168.1.20:4318" ? "placeholder" : expected.startsWith(observed) ? "partial_input" : "other";
  // Keep enough information to distinguish empty, partial, and replaced
  // input while retaining no read-back field text.
  save("gui-address-input-receipt.json", { stage: state.stage, hasFocus: state.hasFocus, keyboardPresent: state.keyboardPresent,
    expectedCharacters: expected.length, observedCharacters: state.observedCharacters, valueCategory });
}

async function exportPreInputSetupFailure(screenshots, attachments, { expectedSha, expectedHash, requests, unexpectedRequests, steps }) {
  // Only our explicitly named pre-input attachments are eligible. Automatic XCTest
  // trees from later actions can contain connection inputs and stay unexported.
  if (requests !== 0 || unexpectedRequests !== 0 || steps.slice(3).some(step => step.screenshotExported)) return;
  const readAttachment = (name, extensions, maxBytes) => readUiTestAttachment(screenshots, attachments, name, extensions, maxBytes);
  const addressStage = steps.slice(0, 3).every(step => step.screenshotExported) && steps.length >= 3;
  const firstTabStage = steps[0]?.screenshotExported === true && steps.slice(1).every(step => !step.screenshotExported);
  if (!addressStage && !firstTabStage && steps.some(step => step.screenshotExported)) return;
  const phase = addressStage ? "address" : "setup";
  const expectedStage = addressStage ? "pre-input-address" : "pre-input-setup";
  const prefix = `00-${phase}-pre-input`;
  const stateBytes = readAttachment(`${prefix}-state`, "json|txt", 16 * 1024);
  if (stateBytes === undefined) {
    save(`gui-${phase}-export-receipt.json`, { stage: expectedStage, result: "unavailable", reason: "fixed-pre-input-state-attachment-not-exported" });
    return;
  }
  const state = JSON.parse(stateBytes.toString("utf8"));
  const count = value => Number.isSafeInteger(value) && value >= 0;
  const tabRoles = ["buttons", "switches", "enabledSwitches", "selectedSwitches"];
  const expectedRoles = { Nearby: [...tabRoles, "staticTexts", "allRoles"], "Saved nodes": tabRoles, "Add Joko node": tabRoles };
  if (state.stage !== expectedStage || state.connectionInputNotStarted !== true
    || state.configuredBundleIdentifier !== bundleId || typeof state.configuredLaunchArgumentsMatchOwnedServers !== "boolean"
    || state.ownedMetroPortReceived !== true || state.ownedProbePortReceived !== true
    || !count(state.applicationState) || !count(state.webViewCount) || !count(state.hierarchyBytes) || state.hierarchyBytes > 128 * 1024
    || typeof state.hierarchyTruncated !== "boolean"
    || Object.entries(expectedRoles).some(([label, roles]) => roles.some(role => !count(state.expectedControls?.[label]?.[role])))) {
    throw new Error("The pre-input setup control receipt did not match its fixed scope.");
  }
  // Rebuild the receipt from fixed fields; never forward arbitrary attachment
  // JSON, launch arguments, server ports, environment or application text.
  const controls = Object.fromEntries(Object.entries(expectedRoles).map(([label, roles]) =>
    [label, Object.fromEntries(roles.map(role => [role, state.expectedControls[label][role]]))]));
  const receipt = { sourceCommit: expectedSha, executableSha256: expectedHash, simulatorUdid: udid, bundleId,
    stage: state.stage, connectionInputNotStarted: true,
    configuredLaunchArgumentsMatchOwnedServers: state.configuredLaunchArgumentsMatchOwnedServers,
    ownedMetroPortReceived: true, ownedProbePortReceived: true, applicationState: state.applicationState,
    webViewCount: state.webViewCount, expectedControls: controls, hierarchyTruncated: state.hierarchyTruncated, attachments: [] };
  save(`gui-${phase}-control-receipt.json`, receipt);
  const screen = readAttachment(`${prefix}-screen`, "png", 8 * 1024 * 1024);
  if (screen !== undefined) {
    if (!screen.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))) throw new Error("The pre-input setup screenshot was not a PNG.");
    const file = `gui-${phase}-pre-input.png`;
    writeFileSync(join(evidence, file), screen);
    receipt.attachments.push({ file, bytes: screen.length, sha256: createHash("sha256").update(screen).digest("hex") });
    save(`gui-${phase}-control-receipt.json`, receipt);
  }
  const tree = readAttachment(`${prefix}-hierarchy`, "txt", 128 * 1024);
  if (tree !== undefined) {
    if (tree.length !== state.hierarchyBytes) throw new Error("The pre-input setup hierarchy did not match its bounded receipt.");
    const file = `gui-${phase}-pre-input-hierarchy.txt`;
    writeFileSync(join(evidence, file), tree);
    receipt.attachments.push({ file, bytes: tree.length, sha256: createHash("sha256").update(tree).digest("hex") });
    save(`gui-${phase}-control-receipt.json`, receipt);
  }
  save(`gui-${phase}-export-receipt.json`, { stage: expectedStage, result: "exported",
    screenshotExported: screen !== undefined, hierarchyExported: tree !== undefined });
}

const modelPickerPhases = ["staged", "applied", "new-task"];
const externalImportPhases = ["staged", "running", "completed"];
const protectedPdfRunPhases = ["before", "after", "revise", "reopened"];
const workspaceReadPhases = [...protectedPdfRunPhases, "diagram", ...workspaceHtmlPhases];

function startWorkspacePdfFixture() {
  const child = fork(join(root, "apps/e2e/src/ios-workspace-pdf-fixture.ts"), [], {
    cwd: root, execArgv: ["--import", "tsx"], stdio: ["ignore", "ignore", "inherit", "ipc"]
  });
  let inputs, pairingCode, paired = false, exit, childError, pairingWindow;
  let pairingWindowRequested = false;
  const issuedCodes = [], steps = [];
  const modelPickerRequests = new Set(), modelPickerReceipts = new Map();
  const externalImportRequests = new Set(), externalImportReceipts = new Map();
  const pairedDraftRequests = new Set(), pairedDraftReceipts = new Map();
  const privateInputRequests = new Set(), privateInputReceipts = new Map();
  let wallpaperSampleRequested = false, wallpaperSampleVerified;
  const groupRequests = new Set(), groupReceipts = new Map();
  const protectedPdfRunRequests = new Set(), protectedPdfRunReceipts = new Map();
  const computerRequests = new Set(), computerReceipts = new Map();
  let runtimeHandoffRequested = false, runtimeHandoffReceipt;
  let linkspanUpgrades = 0;
  const serverInfoResponses = [];
  const terminalRequests = [];
  const setupSteps = new Set(["child-started", "node-started", "manager-paired", "workspace-index-ready", "original-task-completed",
    "original-task-header-access-ready"]);
  const started = Date.now();
  child.once("error", (error) => { childError = error; });
  child.once("exit", (code, signal) => { exit = { code, signal }; });
  child.on("message", (message) => {
    if (message.kind === "setupStep" && setupSteps.has(message.step) && !steps.some(item => item.step === message.step)) {
      steps.push({ step: message.step, elapsedMs: Date.now() - started });
    } else if (message.kind === "ready" && /^http:\/\/127\.0\.0\.1:\d+$/u.test(message.origin)
      && typeof message.publicKey === "string" && /^[0-9a-f]{64}$/u.test(message.pdfSha256)
      && /^[0-9a-f]{64}$/u.test(message.protectedPdfSha256)) {
      inputs = { origin: message.origin, publicKey: message.publicKey, pdfSha256: message.pdfSha256,
        protectedPdfSha256: message.protectedPdfSha256,
        ...(/^cat \/[A-Za-z0-9._/-]+$/u.test(message.terminalCommand) && /^Original PTY reply [a-f0-9]{10}$/u.test(message.terminalOutput)
          && message.terminalComputer === "Terminal fixture computer" ? {
            terminalComputer: message.terminalComputer, terminalCommand: message.terminalCommand, terminalOutput: message.terminalOutput
          } : {}) };
    } else if (message.kind === "simulatorPairingWindow" && pairingWindowRequested && pairingWindow === undefined
      && typeof message.previouslyOpen === "boolean" && message.open === true) {
      pairingWindow = { previouslyOpen: message.previouslyOpen, open: true, elapsedMs: Date.now() - started };
      save("gui-pdf-pairing-window-receipt.json", pairingWindow);
    } else if (message.kind === "simulatorIdentityTransport" && pairingWindowRequested) {
      if (message.effect === "linkspan_upgrade") linkspanUpgrades++;
      if (message.effect === "server_info" && Number.isInteger(message.status)
        && message.status >= 100 && message.status <= 599 && serverInfoResponses.length < 8) {
        serverInfoResponses.push({ status: message.status, elapsedMs: Date.now() - started });
      }
    } else if (message.kind === "simulatorDeviceTerminal" && pairingWindowRequested && terminalRequests.length <= 128
      && typeof message.method === "string" && /^[A-Za-z]{1,64}$/u.test(message.method)
      && (message.status === undefined || Number.isInteger(message.status) && message.status >= 100 && message.status <= 599)) {
      terminalRequests.push({ method: message.method, status: message.status, elapsedMs: Date.now() - started });
      save("gui-device-terminal-requests.json", terminalRequests);
    } else if (message.kind === "pairingCode" && typeof message.code === "string") {
      issuedCodes.push(message.code);
      pairingCode = message.code;
      pdfPairingFormActive = true;
    } else if (message.kind === "paired") {
      paired = true;
      pdfPairingFormActive = false;
    } else if (message.kind === "model-picker-receipt" && modelPickerRequests.has(message.phase)) {
      modelPickerReceipts.set(message.phase, { modelMatches: message.modelMatches === true,
        onlyOriginalTask: message.onlyOriginalTask === true, singleRun: message.singleRun === true });
    } else if (message.kind === "external-import-receipt" && externalImportRequests.has(message.phase)) {
      externalImportReceipts.set(message.phase, { verified: message.verified === true });
    } else if (message.kind === "paired-draft-receipt" && pairedDraftRequests.has(message.phase)) {
      pairedDraftReceipts.set(message.phase, { verified: message.verified === true, text: message.text });
    } else if (message.kind === "private-input-receipt" && privateInputRequests.has(message.phase)) {
      privateInputReceipts.set(message.phase, privateInputReceipt(message));
    } else if (message.kind === "wallpaper-sample-receipt" && wallpaperSampleRequested) {
      wallpaperSampleVerified = message.verified === true;
    } else if (message.kind === "runtime-handoff-receipt" && runtimeHandoffRequested) {
      runtimeHandoffReceipt = { verified: String(message.verified === true), sessionId: message.sessionId, eventId: message.eventId,
        metrics: message.metrics, preview: message.preview };
    } else if (message.kind === "group-receipt" && groupRequests.has(message.phase)) {
      groupReceipts.set(message.phase, { verified: String(message.verified === true),
        ...(message.phase === "prepare" ? { local: message.local, network: message.network, localId: message.localId, networkId: message.networkId,
          asterId: message.asterId, berylId: message.berylId }
          : groupHtmlPhases.includes(message.phase) ? { groupId: message.groupId, inline: message.inline, paged: message.paged,
            inlineBytes: message.inlineBytes, pagedBytes: message.pagedBytes, pixelRequests: message.pixelRequests }
          : message.phase.endsWith("-set") ? { digest: message.digest } : {}) });
    } else if (message.kind === "protected-pdf-receipt" && protectedPdfRunRequests.has(message.phase)) {
      const guide = workspaceHtmlPhases.includes(message.phase);
      const needsDigest = message.phase === "revise" || message.phase === "diagram" || guide;
      const distinct = /^[0-9a-f]{64}$/u.test(message.digest) && message.digest !== inputs?.pdfSha256;
      protectedPdfRunReceipts.set(message.phase, { verified: String(message.verified === true && (!needsDigest || distinct)),
        ...(guide ? { entryBytes: message.entryBytes, chapter: message.chapter, chapterBytes: message.chapterBytes,
          visits: message.visits, privateHeaders: message.privateHeaders, port: message.port } : {}),
        ...(needsDigest && distinct ? { digest: message.digest } : {}) });
    } else if (message.kind === "computer-receipt" && computerRequests.has(message.phase)) {
      const { phase, verified, origin, publicKey, serverId, original, ledger, title, extension, availablePackage, code, digest } = message;
      if (phase === "pair" && typeof code === "string") pdfPairingFormActive = true;
      if (phase === "view" && verified === "true") pdfPairingFormActive = false;
      computerReceipts.set(phase, { verified, ...(phase === "prepare" ? { origin, publicKey, serverId, original, ledger, title, extension, availablePackage }
        : phase === "pair" ? { code } : phase === "share" ? { digest }
        : phase === "automation-prepare" ? { original: message.original, paired: message.paired }
        : phase === "invitations" ? { selected: message.selected, retained: message.retained }
        : phase === "member-note" ? { memberLabel: message.memberLabel }
        : phase === "offline-queue" || phase === "offline-reopen"
          ? { origin, other: message.other, project: message.project, title, text: message.text }
        : phase === "offline-queued" || phase === "offline-reopened" ? { attempts: message.attempts } : {}) });
    }
  });
  return {
    get inputs() { return inputs; },
    get pairingWindow() { return pairingWindow; },
    inputsForSimulator() {
      if (!pairingWindowRequested && inputs !== undefined && !exit && !childError) {
        pairingWindowRequested = true;
        child.send({ kind: "openSimulatorPairingWindow" }, error => { if (error) childError = error; });
      }
      return pairingWindow?.open === true ? inputs : undefined;
    },
    get pairingCode() { return pairingCode; },
    get paired() { return paired; },
    get pairingRequests() { return issuedCodes.length; },
    terminalObservations: () => [...terminalRequests],
    computerReceipt(phase) {
      if (!paired || exit || childError) return undefined;
      if (!computerRequests.has(phase)) {
        computerRequests.add(phase);
        child.send({ kind: "computer-read", phase }, error => { if (error) childError = error; });
      }
      return computerReceipts.get(phase);
    },
    recordedComputerPhase: phase => computerReceipts.get(phase),
    computerObservations() {
      return { verified: computerPhases.filter(phase => computerReceipts.get(phase)?.verified === "true"),
        sha256: computerReceipts.get("share")?.digest };
    },
    modelPickerReceipt(phase) {
      if (!paired || exit || childError) return undefined;
      const observed = modelPickerReceipts.get(phase);
      if (observed) return observed;
      if (!modelPickerRequests.has(phase)) {
        modelPickerRequests.add(phase);
        child.send({ kind: "model-picker-read", phase }, error => { if (error) childError = error; });
      }
      return undefined;
    },
    modelPickerObservations: () => Object.fromEntries(modelPickerReceipts),
    externalImportReceipt(phase) {
      if (!paired || exit || childError) return undefined;
      const observed = externalImportReceipts.get(phase);
      if (observed) return observed;
      if (!externalImportRequests.has(phase)) {
        externalImportRequests.add(phase);
        child.send({ kind: "external-import-read", phase }, error => { if (error) childError = error; });
      }
      return undefined;
    },
    externalImportObservations: () => Object.fromEntries(externalImportReceipts),
    pairedDraftReceipt(phase) {
      if (!paired || exit || childError) return undefined;
      const observed = pairedDraftReceipts.get(phase);
      if (observed) return observed;
      if (!pairedDraftRequests.has(phase)) {
        pairedDraftRequests.add(phase);
        child.send({ kind: "paired-draft-read", phase }, error => { if (error) childError = error; });
      }
      return undefined;
    },
    pairedDraftObservations: () => Object.fromEntries(pairedDraftReceipts),
    privateInputReceipt(phase) {
      if (!paired || exit || childError) return undefined;
      if (!privateInputRequests.has(phase)) {
        privateInputRequests.add(phase);
        child.send({ kind: "private-input-read", phase }, error => { if (error) childError = error; });
      }
      return privateInputReceipts.get(phase);
    },
    privateInputObservations: () => Object.fromEntries(privateInputReceipts),
    get wallpaperSampleVerified() { return wallpaperSampleVerified; },
    requestWallpaperSampleReceipt() {
      if (!paired || exit || childError || wallpaperSampleRequested || !pairedDraftReceipts.get("clear-reply")?.verified) return;
      wallpaperSampleRequested = true;
      child.send({ kind: "wallpaper-sample-read" }, error => { if (error) childError = error; });
    },
    groupReceipt(phase) {
      if (!paired || exit || childError) return undefined;
      const observed = groupReceipts.get(phase);
      if (observed) return observed;
      if (!groupRequests.has(phase)) {
        groupRequests.add(phase);
        child.send({ kind: "group-read", phase }, error => { if (error) childError = error; });
      }
      return undefined;
    },
    groupObservations: () => Object.fromEntries(groupReceipts),
    protectedPdfRunReceipt(phase) {
      if (!paired || exit || childError) return undefined;
      const observed = protectedPdfRunReceipts.get(phase);
      if (observed) return observed;
      if (!protectedPdfRunRequests.has(phase)) {
        protectedPdfRunRequests.add(phase);
        child.send({ kind: "protected-pdf-read", phase }, error => { if (error) childError = error; });
      }
      return undefined;
    },
    protectedPdfRuns: () => Object.fromEntries(protectedPdfRunReceipts),
    requestRuntimeHandoff() {
      if (!paired || exit || childError) return undefined;
      if (!runtimeHandoffRequested) {
        runtimeHandoffRequested = true;
        child.send({ kind: "runtime-handoff-prepare" }, error => { if (error) childError = error; });
      }
      return runtimeHandoffReceipt;
    },
    get runtimeHandoffReceipt() { return runtimeHandoffReceipt; },
    identityTransport() { return { linkspanUpgrades, serverInfoStatuses: serverInfoResponses.map(response => response.status), serverInfoResponses }; },
    async ready() {
      const deadline = started + 120_000;
      try {
        while (!inputs && exit === undefined && !childError && Date.now() < deadline) {
          await delay(150, undefined, { signal: abort.signal });
        }
        if (!inputs || exit || childError) throw new Error("The owned PDF task node did not become ready.");
      } finally {
        save("gui-pdf-fixture-ready-receipt.json", { ready: inputs !== undefined && exit === undefined && childError === undefined,
          elapsedMs: Date.now() - started, steps, ...(exit ?? {}), childStartError: childError !== undefined });
      }
    },
    async close() {
      for (const name of ["gui-test.log", "gui-test-retry.log"]) {
        const path = join(evidence, name);
        if (!existsSync(path)) continue;
        let text = readFileSync(path, "utf8");
        for (const code of [...issuedCodes, computerReceipts.get("pair")?.code]) {
          if (code) text = text.replaceAll(code, "[pairing code]");
        }
        writeFileSync(path, text);
      }
      const started = Date.now();
      const result = await stopOwnedPdfFixtureProcess(child);
      save("gui-pdf-fixture-cleanup-receipt.json", { confirmedExit: result !== undefined,
        elapsedMs: Date.now() - started, ...result });
      if (result?.exitCode !== 0 || childError) throw new Error("The owned PDF task node did not close cleanly.");
    }
  };
}

async function prepareWallpaperPhoto(simulatorUdid) {
  const image = join(evidence, "wallpaper-source.png");
  await writeWallpaperTestImage(image);
  const sha256 = await hashFile(image);
  // First-use initialization can otherwise block addmedia. Photos takes
  // foreground, so finish both operations before the observed native reopen.
  await command("xcrun", ["simctl", "launch", simulatorUdid, "com.apple.mobileslideshow"],
    { timeout: 45_000, startupLabel: "launch-owned-photo-library" });
  await command("xcrun", ["simctl", "addmedia", simulatorUdid, image],
    { timeout: simulatorPhotoImportTimeoutMs, startupLabel: "import-owned-wallpaper-photo" });
  return { result: "passed", sha256 };
}

async function exportUiSteps(xcresult, screenshots, test, names) {
  await command("xcrun", ["xcresulttool", "export", "attachments", "--path", xcresult, "--output-path", screenshots], { timeout: 60_000 });
  const files = readdirSync(screenshots, { recursive: true });
  const attachments = files.filter(name => name.endsWith(".json")).flatMap((name) => {
    const manifest = JSON.parse(readFileSync(join(screenshots, name), "utf8"));
    return Array.isArray(manifest) ? manifest : [];
  }).filter((entry) => entry.testIdentifier === "JokoConnectionUITests/" + test + "()")
    .flatMap((entry) => entry.attachments ?? []).filter((attachment) => attachment.deviceId === udid);
  const selectedScreenshots = join(evidence, "gui-screenshots");
  mkdirSync(selectedScreenshots, { recursive: true });
  const steps = names.map((name) => {
    const matches = attachments.filter((attachment) => new RegExp(`^${name}(?:_[0-9]+_[A-Fa-f0-9-]{36})?(?:\\.png)?$`, "u")
      .test(attachment.suggestedHumanReadableName ?? "")
      && /^[a-f0-9-]{36}\.png$/iu.test(attachment.exportedFileName ?? ""));
    if (matches.length !== 1) return { name, screenshotExported: false };
    const path = join(screenshots, matches[0].exportedFileName);
    if (!lstatSync(path).isFile()) return { name, screenshotExported: false };
    const bytes = readFileSync(path);
    if (!bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))) return { name, screenshotExported: false };
    writeFileSync(join(selectedScreenshots, `${name}.png`), bytes);
    return { name, screenshotExported: true, sha256: createHash("sha256").update(bytes).digest("hex") };
  });
  return { attachments, steps, selectedScreenshots };
}

async function runConnectionUiTests(app, metroLocation, expectedSha, expectedHash, reopenedPid, minimumOsVersion, workspacePdf, photoImport, ocr) {
  const owner = { simulatorUdid: udid, deviceName, bundleId, installedExecutable };
  const isCurrent = () => udid === owner.simulatorUdid && deviceName === owner.deviceName
    && bundleId === owner.bundleId && installedExecutable === owner.installedExecutable && !metroClosed;
  const assertIdentity = async (phase, expectedPid = reopenedPid) => {
    abort.signal.throwIfAborted();
    if (!isCurrent()) {
      throw new Error("The owned Simulator application identity changed during UI testing.");
    }
    if (await command("git", ["rev-parse", "HEAD"]) !== expectedSha || await hashFile(join(app, executable)) !== expectedHash) {
      throw new Error("The source or compiled application changed during UI testing; refusing a different artifact identity.");
    }
    const identityStage = stage;
    const container = await locateInstalledSimulatorApplication({ owner, command, phase, signal: abort.signal, isCurrent,
      getReceipt: () => startupCommandReceipts.at(-1),
      onRetry: () => { stage = `retry ${identityStage}`; } });
    stage = identityStage;
    const installed = realpathSync(join(container, executable));
    if (installed !== owner.installedExecutable || await hashFile(installed) !== expectedHash) throw new Error("The installed application changed during UI testing.");
    installedExecutable = installed;
    if (metroClosed) throw new Error("The owned same-checkout Metro exited during UI testing.");
    return assertReopenedApplicationProcess(expectedPid, phase);
  };
  stage = "UI-test reopened application identity verification";
  await assertIdentity("pre-ui-build");
  const pdfScreenshots = ["11-original-workspace-pdf", "11-workspace-file-details", "11-pdf-find-result", "12-pdf-word-held", "12-native-pdf-selection", "13-pdf-word-pasted",
    "reopened-workspace-pdf"];
  const diagramScreenshots = ["diagram-original", "diagram-zoomed", "diagram-source", "diagram-restored"];
  const modelPickerScreenshots = ["14-task-model-favorites", "15-new-task-model-favorites"];
  const externalImportScreenshots = ["16-cross-project-import-progress", "17-cross-project-import-result", "17-cross-project-original-task-opened"];
  const runtimeHandoffScreenshot = "original-runtime-handoff";
  const runtimeHandoffClosedScreenshot = "original-runtime-handoff-closed";
  const sceneFrames = ["ios-builtin-still", "ios-builtin-motion-start", "ios-builtin-motion-later", "ios-builtin-scenes"];
  const wallpaperScreenshots = verifyWorkspacePdf ? ["wallpaper-light-12", "wallpaper-light-90", "wallpaper-light-0",
    "wallpaper-light-restored", "wallpaper-dark-12", "wallpaper-dark-0", "wallpaper-dark-90"] : [];
  const protectedPdfScreenshots = ["protected-pdf-rejected-password", "protected-pdf-open", "protected-pdf-system-share"];
  const names = ["01-connection-page", "02-saved-nodes", "03-nearby", sdkRuntime === 'http-connect-native' ? "04-webrtc-unavailable" : "04-webrtc-mode", "04-invalid-address", "05-local-identity-error",
    "06-inspection-pending", "07-cancelled-draft-retained", "08-returned-address-draft", "09-dark-theme", "10-light-theme",
    ...(sdkRuntime === 'http-connect-native' ? ['11-http-connect-invitation'] : []),
    ...(verifyWorkspacePdf ? [...terminalScreenshots, ...pdfScreenshots, ...diagramScreenshots, ...workspaceHtmlScreenshots, ...privateInputScreenshots, ...pairedDraftScreenshots, ...modelPickerScreenshots, ...externalImportScreenshots,
      runtimeHandoffScreenshot, runtimeHandoffClosedScreenshot, ...protectedPdfScreenshots] : []),
    ...(verifyNarrowPartnerDirectory ? ["11-partner-directory-390"] : []), ...wallpaperScreenshots,
    ...(verifyWorkspacePdf ? ["ios-app-icon-choices", "ios-app-icon-portrait", "ios-app-icon-default", ...sceneFrames,
      ...partnerWallpaperScreenshots, ...groupPhotoScreenshots, ...groupHtmlScreenshots, "ios-automation-keep", "ios-automation-discard"] : []),
    ...(verifyWorkspacePdf ? computerScreenshots : [])];
  const homeSearchScreenshot = "11-home-search-above-keyboard";
  const progressNames = new Set([...names, homeSearchScreenshot, "01-saved-nodes-retapped", "02-nearby-retapped",
    "04-https-selected", "04-address-tapped", "04-address-quickpath-dismissed",
    "04-address-typing", "04-address-typed", "04-address-input-restored", "04-address-value-observed",
    "11-pdf-address-and-key-confirmed", "11-pdf-identity-check-tapped", "11-pdf-identity-confirmed", "11-pdf-pairing-available",
    "11-pdf-pairing-request-tapped", "11-pdf-pairing-code-issued", "11-pdf-pairing-submitted", "11-pdf-paired-task-visible",
    "11-device-menu-tapped", "11-device-menu-visible", "11-device-terminal-open-tapped", "11-device-terminal-ready",
    "11-device-terminal-focused", "11-device-terminal-sent", "11-device-terminal-close-tapped", "11-device-terminal-closed",
    "11-home-search-waiting-for-field", "11-home-search-field-tapped", "11-home-search-keyboard-visible", "11-home-search-field-above-keyboard",
    "11-home-search-nonmatching-task-hidden", "11-home-search-matching-query-entered",
    ...["draft", "restored-draft", "wallpaper", "diagnostics"].flatMap(name => [name + "-editor-tapped", name + "-keyboard-visible"]),
    "wallpaper-sent", "wallpaper-reply", "wallpaper-earlier-prompt-visible", "wallpaper-sample-tail-visible", "wallpaper-code-visible",
    "wallpaper-picker-requested", "wallpaper-thumbnail-found", "wallpaper-thumbnail-tapped", "wallpaper-photo-selected",
    "diagnostics-sent", "diagnostics-purpose", "diagnostics-auto-stop", "diagnostics-range", "diagnostics-size",
    "11-partner-directory-back-tapped", "11-partner-directory-back-retapped", "11-partner-directory-home-restored", "11-pdf-original-task-tapped",
    "11-pdf-find-tapped", "11-pdf-find-opened", "11-pdf-find-submitted",
    "17-cross-project-result-tapped", "17-cross-project-header-visible",
    "handoff-metrics-matched", "handoff-view-tapped", "handoff-view-retapped", "handoff-consumed",
    "11-pdf-task-read-retried", "11-pdf-header-role-retry-tapped", "11-pdf-partner-read-retry-tapped",
    "11-pdf-task-opened", "11-pdf-task-link-visible", "11-pdf-task-link-tapped", "12-native-pdf-copy-tapped",
    "12-native-pdf-back-to-files", "12-native-pdf-back-to-task", "12-native-pdf-task-ready", "12-native-pdf-editor-tapped",
    "diagram-preview-opened", "diagram-preview-ready"]);
  // A loopback-only Connect error endpoint exercises the real native transport.
  // It never supplies a node identity, challenge, credential or successful pair.
  let requests = 0, unexpectedRequests = 0, screenshotCount = 0;
  let testAttempt = 0, testStartedAt;
  let protectedPdfShare, protectedPdfShareFinished;
  let loginQrRead, loginQrOpened, loginQrReturned;
  async function currentLoginQr() {
    const login = workspacePdf?.privateInputObservations().login;
    if (!login?.verified || !isCurrent() || !owner.deviceName?.startsWith("joko-ci-")) return undefined;
    const container = await sim("get_app_container", owner.simulatorUdid, owner.bundleId, "data");
    const file = await readSharedLoginQr(container, login.digest, hashFile);
    return isCurrent() ? file : undefined;
  }
  let widgetUsage, widgetRead;
  let offlinePhases = [];
  const progress = [];
  const probe = createHttpServer((request, response) => {
    const computerPhase = request.url?.startsWith("/ci-computer/") ? request.url.slice("/ci-computer/".length) : undefined;
    if (request.method === "POST" && request.url === "/ci-widget-usage" && workspacePdf?.paired && testStartedAt !== undefined) {
      request.resume();
      widgetRead ??= (async () => {
        if (!isCurrent() || !owner.deviceName?.startsWith("joko-ci-")) return { verified: false };
        const container = await sim("get_app_container", owner.simulatorUdid, owner.bundleId, "group.app.joko.mobile.widgets");
        if (!isAbsolute(container) || !lstatSync(container).isDirectory()) return { verified: false };
        const file = join(container, "home-surfaces-v1.json");
        const expected = workspacePdf.computerReceipt("prepare")?.ledger;
        for (let attempt = 0; attempt < 80 && isCurrent(); attempt++) {
          if (existsSync(file)) {
            const info = lstatSync(file);
            if (!info.isFile() || info.size > 12 * 1024) return { verified: false };
            const bytes = readFileSync(file);
            const value = JSON.parse(bytes.toString("utf8"));
            if (value.temporary === false && typeof value.computer === "string" && value.computer.trim()
              && value.computer.length <= 48 && value.expiresAt > Date.now() && value.expiresAt <= Date.now() + 300_000
              && /^[a-f0-9]{64}$/u.test(value.owner) && value.usage?.totalTokens === "37"
              && value.usage.totalTokens + " · " + value.usage.day + " UTC" === expected
              && Array.isArray(value.quotas) && value.quotas.length <= 12
              && Object.keys(value).every(key => ["owner", "computer", "temporary", "expiresAt", "locale", "usage", "quotas"].includes(key))) {
              return { verified: true, sha256: createHash("sha256").update(bytes).digest("hex") };
            }
          }
          await delay(250, undefined, { signal: abort.signal });
        }
        return { verified: false };
      })().catch(() => ({ verified: false })).then(receipt => { widgetUsage = receipt; });
      if (!widgetUsage) { response.writeHead(202); response.end(); return; }
      response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      response.end(JSON.stringify({ verified: String(widgetUsage.verified) }));
      return;
    }
    if (request.method === "POST" && (computerPhases.includes(computerPhase) || offlinePhases.includes(computerPhase)) && testStartedAt !== undefined) {
      request.resume();
      const receipt = workspacePdf?.computerReceipt(computerPhase);
      if (!receipt) { response.writeHead(workspacePdf === undefined ? 204 : 202); response.end(); return; }
      response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      response.end(JSON.stringify(receipt)); return;
    }
    if (request.method === "POST" && request.url === "/ci-login-qr-preview" && testStartedAt !== undefined) {
      request.resume();
      loginQrOpened ??= currentLoginQr().then(file => { loginQrRead = file ?? null; }).catch(() => { loginQrRead = null; });
      if (loginQrRead === undefined) { response.writeHead(202); response.end(); return; }
      response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      response.end(JSON.stringify(loginQrRead ? { prefix: loginQrRead.name.slice(0, 16) } : {}));
      return;
    }
    const privatePhase = request.url?.startsWith("/ci-private-input/") ? request.url.slice("/ci-private-input/".length) : undefined;
    if (request.method === "POST" && privateInputPhases.includes(privatePhase) && testStartedAt !== undefined) {
      request.resume();
      const receipt = workspacePdf?.privateInputReceipt(privatePhase);
      if (!receipt) { response.writeHead(workspacePdf === undefined ? 204 : 202); response.end(); return; }
      if (privatePhase === "returned" && receipt.verified && !receipt.digest) {
        loginQrReturned ??= currentLoginQr().then(file => {
          if (!file || file.name !== loginQrRead?.name || file.digest !== loginQrRead.digest) {
            receipt.verified = false;
            return;
          }
          receipt.digest = file.digest;
        }).catch(() => { receipt.verified = false; });
        response.writeHead(202); response.end(); return;
      }
      response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      response.end(JSON.stringify({ verified: String(receipt.verified) }));
      return;
    }
    const modelPhase = request.url?.startsWith("/ci-model-picker/") ? request.url.slice("/ci-model-picker/".length) : undefined;
    if (request.method === "GET" && modelPickerPhases.includes(modelPhase)) {
      const receipt = workspacePdf?.modelPickerReceipt(modelPhase);
      if (!receipt) { response.writeHead(workspacePdf === undefined ? 204 : 202); response.end(); return; }
      response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      response.end(JSON.stringify(Object.fromEntries(Object.entries(receipt).map(([field, value]) => [field, String(value)]))));
      return;
    }
    const importPhase = request.url?.startsWith("/ci-external-import/") ? request.url.slice("/ci-external-import/".length) : undefined;
    if (externalImportPhases.includes(importPhase) && request.method === (importPhase === "running" ? "POST" : "GET")) {
      request.resume();
      const receipt = workspacePdf?.externalImportReceipt(importPhase);
      if (!receipt) { response.writeHead(workspacePdf === undefined ? 204 : 202); response.end(); return; }
      response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      response.end(JSON.stringify({ verified: String(receipt.verified) }));
      return;
    }
    const draftPhase = request.url?.startsWith("/ci-paired-draft/") ? request.url.slice("/ci-paired-draft/".length) : undefined;
    if (pairedDraftPhases.includes(draftPhase) && request.method === (draftPhase === "reply" ? "GET" : "POST")) {
      request.resume();
      const receipt = workspacePdf?.pairedDraftReceipt(draftPhase);
      if (!receipt) { response.writeHead(workspacePdf === undefined ? 204 : 202); response.end(); return; }
      response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      response.end(JSON.stringify({ verified: String(receipt.verified), text: receipt.text }));
      return;
    }
    if (request.method === "POST" && request.url === "/ci-runtime-handoff") {
      request.resume();
      const receipt = workspacePdf?.requestRuntimeHandoff();
      if (!receipt) { response.writeHead(workspacePdf === undefined ? 204 : 202); response.end(); return; }
      response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      response.end(JSON.stringify(receipt));
      return;
    }
    const groupPhase = request.url?.startsWith("/ci-group/") ? request.url.slice("/ci-group/".length) : undefined;
    if (request.method === "POST" && (groupPhotoPhases.includes(groupPhase) || groupHtmlPhases.includes(groupPhase))) {
      request.resume();
      const receipt = workspacePdf?.groupReceipt(groupPhase);
      if (!receipt) { response.writeHead(workspacePdf === undefined ? 204 : 202); response.end(); return; }
      response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      response.end(JSON.stringify(receipt));
      return;
    }
    const pdfRunPhase = request.url?.startsWith("/ci-protected-pdf/") ? request.url.slice("/ci-protected-pdf/".length) : undefined;
    if (request.method === "POST" && workspaceReadPhases.includes(pdfRunPhase)) {
      request.resume();
      const receipt = workspacePdf?.protectedPdfRunReceipt(pdfRunPhase);
      if (!receipt) { response.writeHead(workspacePdf === undefined ? 204 : 202); response.end(); return; }
      response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      response.end(JSON.stringify(receipt));
      return;
    }
    if (request.method === "POST" && pdfRunPhase === "share" && workspacePdf?.paired) {
      request.resume();
      if (protectedPdfShareFinished === undefined) {
        protectedPdfShareFinished = (async () => {
          const container = await sim("get_app_container", owner.simulatorUdid, owner.bundleId, "data");
          const cache = join(container, "Library", "Caches", "joko-file-share");
          if (!existsSync(cache) || !lstatSync(cache).isDirectory()) return { verified: false };
          const files = readdirSync(cache, { withFileTypes: true }).filter(entry => entry.isDirectory())
            .map(entry => join(cache, entry.name, "protected-reading.pdf"))
            .filter(file => existsSync(file) && lstatSync(file).isFile());
          if (files.length !== 1) return { verified: false };
          const digest = await hashFile(files[0]);
          return { digest, verified: digest === workspacePdf.inputs?.protectedPdfSha256 };
        })().catch(() => ({ verified: false })).then(receipt => { protectedPdfShare = receipt; });
      }
      if (!protectedPdfShare) { response.writeHead(202); response.end(); return; }
      response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      response.end(JSON.stringify({ verified: String(protectedPdfShare.verified), digest: protectedPdfShare.digest }));
      return;
    }
    if (request.method === "POST" && request.url === "/ci-wallpaper-sample" && workspacePdf !== undefined && testStartedAt !== undefined) {
      request.resume();
      workspacePdf.requestWallpaperSampleReceipt();
      if (workspacePdf.wallpaperSampleVerified === undefined) { response.writeHead(202); response.end(); return; }
      response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      response.end(JSON.stringify({ verified: String(workspacePdf.wallpaperSampleVerified) }));
      return;
    }
    if (request.method === "POST" && request.url === "/ci-wallpaper-photo" && workspacePdf !== undefined && testStartedAt !== undefined) {
      request.resume();
      if (!photoImport) { response.writeHead(202); response.end(); return; }
      response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      response.end(JSON.stringify(photoImport));
      return;
    }
    if (request.method === "GET" && (request.url === "/ci-pdf-fixture" || request.url === "/ci-pdf-pairing-code")) {
      const value = request.url === "/ci-pdf-fixture" ? workspacePdf?.inputsForSimulator()
        : workspacePdf?.pairingCode ? { code: workspacePdf.pairingCode } : undefined;
      if (!value) { response.writeHead(workspacePdf === undefined ? 204 : 202); response.end(); return; }
      response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      response.end(JSON.stringify(request.url === "/ci-pdf-fixture" && verifyNarrowPartnerDirectory
        ? { ...value, narrowPartnerDirectory: "1" } : value)); return;
    }
    if (request.method === "GET" && request.url === "/ci-probe-status") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ identityRequests: requests })); return;
    }
    const checkpoint = request.url?.startsWith("/ci-probe-progress/") ? request.url.slice("/ci-probe-progress/".length) : undefined;
    if (request.method === "POST" && testStartedAt !== undefined && progressNames.has(checkpoint)) {
      request.resume();
      if (!progress.some(item => item.attempt === testAttempt && item.checkpoint === checkpoint)) {
        progress.push({ attempt: testAttempt, checkpoint, elapsedMs: Date.now() - testStartedAt });
      }
      response.writeHead(204); response.end(); return;
    }
    if (request.method !== "POST" || !request.url?.endsWith("/GetServerInfo")) {
      unexpectedRequests++; response.writeHead(404); response.end(); return;
    }
    request.resume(); requests++;
    if (requests === 1) {
      response.writeHead(503, { "content-type": "application/json" });
      response.end(JSON.stringify({ code: "unavailable", message: "CI local identity probe unavailable" }));
    } else if (requests > 2) { response.writeHead(503); response.end(); }
    // Request two deliberately remains pending until the user presses Cancel.
  });
  await new Promise((accept, reject) => { probe.once("error", reject); probe.listen(0, "127.0.0.1", accept); });
  const probePort = probe.address().port;
  const derivedData = join(evidence, "ui-test-derived-data"), project = join(evidence, "JokoCIUITests.xcodeproj");
  const common = ["-project", project, "-scheme", "JokoCIUITests", "-configuration", "Debug", "-sdk", "iphonesimulator",
    "-destination", `platform=iOS Simulator,id=${udid}`, "-destination-timeout", "30", "-derivedDataPath", derivedData,
    "-parallel-testing-enabled", "NO", "-maximum-concurrent-test-simulator-destinations", "1"];
  let xcresult = join(evidence, "gui.xcresult");
  const screenshots = join(evidence, "ui-test-attachments");
  const testAndReadSummary = async (logName, test = "testConnectionPageInteractions") => {
    testAttempt += 1;
    testStartedAt = Date.now();
    let executionError;
    try {
      // The relay sequence already used eight minutes up to the first model
      // change. It must still visit import, handoff, seven wallpaper frames,
      // protected PDF, both group pickers, a second pairing, and live Pi consent.
      await guiCommand([...common, "test-without-building", "-resultBundlePath", xcresult,
        "-only-testing:JokoCIUITests/JokoConnectionUITests/" + test], logName,
        (verifyWorkspacePdf && test === "testConnectionPageInteractions" ? 30 : 5) * 60_000);
    } catch (error) { executionError = error; }
    if (abort.signal.aborted) throw executionError ?? abort.signal.reason;
    const summary = await readUiTestSummary(() => {
      if (!existsSync(xcresult)) throw new Error("Apple UI testing produced no xcresult receipt.");
      return command("xcrun", ["xcresulttool", "get", "test-results", "summary", "--path", xcresult]);
    }, executionError);
    return { summary, executionError };
  };
  const verifyOfflineRestart = async (previousPid, { test, phases, frames }) => {
    const name = phases[0];
    stage = "offline task creation " + name;
    // The full connection test and the post-test framebuffer are already
    // complete. Re-check ownership immediately before each intentional stop.
    await assertIdentity("post-ui-test", previousPid);
    await sim("terminate", udid, bundleId);
    for (let count = 0; count < 20 && await alive(previousPid); count++) await delay(250, undefined, { signal: abort.signal });
    if (await alive(previousPid)) throw new Error("The paired process did not exit before the offline launch.");
    const until = Date.now() + 10_000;
    while (!workspacePdf.computerReceipt(phases[0]) && Date.now() < until) await delay(100, undefined, { signal: abort.signal });
    if (workspacePdf.recordedComputerPhase(phases[0])?.verified !== "true") throw new Error("The original node is not isolated.");
    const pid = await launch(metroLocation, expectedHash);
    if (pid === previousPid || pid === reopenedPid) throw new Error("Offline creation requires a fresh process.");
    await assertIdentity("pre-ui-build", pid);
    offlinePhases = phases;
    xcresult = join(evidence, "gui-" + name + ".xcresult");
    const { summary, executionError } = await testAndReadSummary("gui-" + name + ".log", test);
    offlinePhases = [];
    const { steps } = await exportUiSteps(xcresult, join(evidence, "attachments-" + name), test, frames);
    const receipt = { sourceCommit: expectedSha, executableSha256: expectedHash, simulatorUdid: udid, bundleId,
      test, previousPid, pid, summary, steps, verified: phases.filter(phase => workspacePdf.recordedComputerPhase(phase)?.verified === "true"),
      blockedAttempts: Number(workspacePdf.recordedComputerPhase(phases[1])?.attempts), testExitSucceeded: !executionError };
    save("gui-" + name + "-receipt.json", receipt);
    if (executionError) throw executionError;
    await assertIdentity("post-ui-test", pid);
    if (requests !== 2 || unexpectedRequests !== 0 || !offlineCreationVerified(receipt)) {
      throw new Error("Incomplete same-pairing offline creation proof for " + name + ".");
    }
    return receipt;
  };
  let uiFailed = false;
  try {
    stage = "Apple UI-test target preparation";
    await command("ruby", [join(root, "scripts/ci/ios-prepare-ui-tests.rb"), project,
      join(root, "scripts/ci/ios-connection-ui-tests.swift"), metroLocation, String(probePort), minimumOsVersion, sdkRuntime]);
    stage = "Apple UI-test runner build";
    await guiCommand([...common, "build-for-testing"], "gui-build.log", 5 * 60_000);
    stage = "UI-test runner prepared application identity verification";
    await assertIdentity("post-ui-build");
    stage = "actual connection page UI operations";
    let { summary, executionError } = await testAndReadSummary("gui-test.log");
    if (executionError && isUiRunnerAccessibilityStartupFailure(summary, requests, unexpectedRequests)) {
      save("gui-initial-summary.json", summary);
      await assertIdentity("post-ui-build");
      xcresult = join(evidence, "gui-retry.xcresult");
      ({ summary, executionError } = await testAndReadSummary("gui-test-retry.log"));
    }
    stage = "Apple UI-test evidence export";
    save("gui-summary.json", summary);
    if (progress.some(item => item.attempt === testAttempt && item.checkpoint === "ios-app-icon-choices")) {
      const end = Date.now();
      const logs = await command("xcrun", ["simctl", "spawn", udid, "log", "show", "--style", "json",
        "--last", Math.ceil((end - testStartedAt) / 1000) + "s", "--predicate",
        'subsystem == "app.joko.mobile" AND category == "icon-selection"'], { timeout: 15_000 })
        .then(value => JSON.parse(value)).catch(() => undefined);
      save("gui-app-icon-receipt.json", { available: Array.isArray(logs),
        observations: projectIconChanges(logs, { installedExecutable, simulatorUdid: udid, start: testStartedAt, end }) });
    }
    if (verifyWorkspacePdf && summary.devicesAndConfigurations?.some(({ device }) => Number.parseInt(device?.osVersion, 10) >= 26)) {
      names.push(homeSearchScreenshot);
    }
    if (verifyWorkspacePdf && progress.some(item => item.attempt === testAttempt && item.checkpoint === "11-pdf-task-read-retried")) {
      names.push("11-pdf-task-read-retried");
    }
    const { attachments, steps, selectedScreenshots } = await exportUiSteps(xcresult, screenshots, "testConnectionPageInteractions", names);
    screenshotCount = steps.filter(step => step.screenshotExported).length;
    const terminalCalls = workspacePdf?.terminalObservations();
    const terminal = terminalCalls && { calls: terminalCalls.length,
      passed: terminalCalls.length <= 128 && terminalVerified(terminalCalls, steps) };
    const protectedPdfRuns = workspacePdf?.protectedPdfRuns();
    const workspaceHtml = protectedPdfRuns === undefined ? undefined : {
      passed: workspaceHtmlVerified(protectedPdfRuns, steps),
      observations: Object.fromEntries(workspaceHtmlPhases.map(phase => [phase, protectedPdfRuns[phase]]))
    };
    const pdfTask = workspacePdf === undefined ? undefined : {
      pdfSha256: workspacePdf.inputs?.pdfSha256, revisedPdfSha256: protectedPdfRuns.revise?.digest,
      pairingRequests: workspacePdf.pairingRequests,
      pairedIosDevice: workspacePdf.paired,
      pairingWindowOpened: workspacePdf.pairingWindow?.open === true,
      identityTransport: workspacePdf.identityTransport(),
      passed: workspacePdf.pairingWindow?.open === true && workspacePdf.paired && workspacePdf.pairingRequests === 1
        && protectedPdfRuns.revise?.verified === "true" && protectedPdfRuns.reopened?.verified === "true"
        && pdfScreenshots.every(name => steps.some(step => step.name === name && step.screenshotExported))
    };
    const diagram = workspacePdf === undefined ? undefined : {
      sourceSha256: protectedPdfRuns.diagram?.digest,
      passed: protectedPdfRuns.diagram?.verified === "true"
        && diagramScreenshots.every(name => steps.some(step => step.name === name && step.screenshotExported))
    };
    const modelPickerObservations = workspacePdf?.modelPickerObservations();
    const modelPicker = modelPickerObservations === undefined ? undefined : { observations: modelPickerObservations,
      passed: modelPickerPhases.every(phase => {
        const receipt = modelPickerObservations[phase];
        return receipt?.modelMatches && receipt.onlyOriginalTask && receipt.singleRun;
      }) && modelPickerScreenshots.every(name => steps.some(step => step.name === name && step.screenshotExported)) };
    const externalImportObservations = workspacePdf?.externalImportObservations();
    const externalImport = externalImportObservations === undefined ? undefined : { observations: externalImportObservations,
      passed: externalImportPhases.every(phase => externalImportObservations[phase]?.verified === true)
        && externalImportScreenshots.every(name => steps.some(step => step.name === name && step.screenshotExported)) };
    const pairedDraftObservations = workspacePdf?.pairedDraftObservations();
    const privateObservations = workspacePdf?.privateInputObservations();
    const privateInput = privateObservations === undefined ? undefined : { observations: privateObservations,
      passed: privateInputVerified(privateObservations, steps) };
    const pairedDraft = pairedDraftObservations === undefined ? undefined : { observations: pairedDraftObservations,
      passed: pairedDraftVerified(pairedDraftObservations, steps) };
    const groupObservations = workspacePdf?.groupObservations();
    const groupPhoto = groupObservations === undefined ? undefined : {
      observations: Object.fromEntries(groupPhotoPhases.map(key => [key, groupObservations[key]])),
      passed: groupPhotoVerified(groupObservations, steps) };
    const groupHtml = groupObservations === undefined ? undefined : {
      observations: Object.fromEntries(groupHtmlPhases.map(key => [key, groupObservations[key]])),
      passed: groupHtmlVerified(groupObservations, steps) };
    const computerObservations = workspacePdf?.computerObservations();
    const computers = computerObservations && { ...computerObservations, widgetUsage,
      passed: computerVerified(computerObservations, widgetUsage, steps) };
    const protectedPdf = protectedPdfRuns === undefined ? undefined : { runs: protectedPdfRuns, share: protectedPdfShare,
      passed: protectedPdfRunPhases.every(phase => protectedPdfRuns[phase]?.verified === "true") && protectedPdfShare?.verified === true
        && protectedPdfScreenshots.every(name => steps.some(step => step.name === name && step.screenshotExported)) };
    const wallpaper = verifyWorkspacePdf ? { photoImport, sampleVerified: workspacePdf?.wallpaperSampleVerified === true,
      partnerVerified: partnerWallpaperVerified(groupObservations?.prepare, steps),
      checkout: await Promise.all(Object.entries(checkoutWallpaperWords).map(async ([name, terms]) => {
        const step = steps.find(item => item.name === name && item.screenshotExported);
        if (!step) return { name, passed: false };
        const frame = join(selectedScreenshots, `${name}.png`);
        const { words } = JSON.parse(await command(join(evidence, "screen-text"), [frame, "--wallpaper-words"], { timeout: 10_000 }));
        return { name, sha256: step.sha256, ...await observeWallpaperFrame(frame, 90, true, words, undefined, terms) };
      })),
      motion: sceneFrames.every(name => steps.some(step => step.name === name && step.screenshotExported))
        ? await observeWallpaperMotion(...sceneFrames.map(name => join(selectedScreenshots, `${name}.png`)))
        : { passed: false },
      observations: await Promise.all(wallpaperScreenshots.map(async name => {
      const step = steps.find(item => item.name === name);
      if (!step?.screenshotExported) return { name, passed: false };
      const [, theme, value] = name.split("-");
      const visibility = value === "restored" ? 90 : Number(value);
      const frame = join(selectedScreenshots, `${name}.png`);
      const words = visibility === 90
        ? JSON.parse(await command(join(evidence, "screen-text"), [frame, "--wallpaper-words"], { timeout: 10_000 })).words : [];
      return { name, sha256: step.sha256, ...await observeWallpaperFrame(frame, visibility, theme === "dark", words) };
    })) } : undefined;
    if (wallpaper) wallpaper.passed = wallpaper.motion.passed && wallpaper.sampleVerified && wallpaper.partnerVerified
      && photoImport?.result === "passed" && wallpaper.observations.every(observed => observed.passed)
      && wallpaper.checkout.every(observed => observed.passed);
    const handoffReceipt = workspacePdf?.runtimeHandoffReceipt;
    const handoffFrame = steps.find(step => step.name === runtimeHandoffScreenshot && step.screenshotExported);
    const handoffClosedFrame = steps.find(step => step.name === runtimeHandoffClosedScreenshot && step.screenshotExported);
    const runtimeHandoff = verifyWorkspacePdf ? { eventId: handoffReceipt?.eventId, sessionId: handoffReceipt?.sessionId,
      screenshotSha256: handoffFrame?.sha256, closedScreenshotSha256: handoffClosedFrame?.sha256,
      passed: handoffReceipt?.verified === "true" && handoffFrame !== undefined && handoffClosedFrame !== undefined } : undefined;
    save("gui-steps.json", { sourceCommit: expectedSha, executableSha256: expectedHash, simulatorUdid: udid, bundleId, sdkRuntime,
      steps, screenshotCount, localIdentityRequests: requests, unexpectedRequests, pdfTask, modelPicker, externalImport, pairedDraft, wallpaper, runtimeHandoff,
      terminal, groupPhoto, groupHtml, protectedPdf, diagram, workspaceHtml, computers, privateInput,
      testExitSucceeded: !executionError, passed: !executionError && summary.result === "Passed" && summary.passedTests === 1
        && summary.failedTests === 0 && summary.skippedTests === 0 && steps.every(step => step.screenshotExported)
        && (!verifyWorkspacePdf || pdfTask?.passed === true && modelPicker?.passed === true && externalImport?.passed === true
          && pairedDraft?.passed === true && wallpaper?.passed === true && runtimeHandoff?.passed === true && groupPhoto?.passed === true
          && protectedPdf?.passed === true && diagram?.passed === true && computers?.passed === true && terminal?.passed === true
          && privateInput?.passed === true && groupHtml?.passed === true && workspaceHtml?.passed === true) });
    if (executionError || summary.result !== "Passed") {
      try {
        exportFirstAddressFailure(screenshots, attachments, { requests, unexpectedRequests, steps, progress });
        await exportPreInputSetupFailure(screenshots, attachments, { expectedSha, expectedHash, requests, unexpectedRequests, steps });
      }
      catch { save("gui-pre-input-export-receipt.json", { result: "failed", onlyAllowlistedPreInputAttachmentsExported: true }); }
    }
    stage = "actual connection page UI operations";
    if (executionError) throw executionError;
    if (summary.result !== "Passed" || summary.passedTests !== 1 || summary.failedTests !== 0 || summary.skippedTests !== 0
      || !steps.every(step => step.screenshotExported) || requests !== 2 || unexpectedRequests !== 0
      || (verifyWorkspacePdf && (pdfTask?.passed !== true || modelPicker?.passed !== true || externalImport?.passed !== true
        || pairedDraft?.passed !== true || wallpaper?.passed !== true || runtimeHandoff?.passed !== true || groupPhoto?.passed !== true
        || protectedPdf?.passed !== true || diagram?.passed !== true || computers?.passed !== true || terminal?.passed !== true
        || privateInput?.passed !== true || groupHtml?.passed !== true || workspaceHtml?.passed !== true))) {
      throw new Error("The actual UI test or its complete screenshot/transport receipts did not pass; see gui-summary.json and gui-steps.json.");
    }
    // XCTest activates the already observed reopened occurrence. A replacement
    // with the same executable bytes still fails this exact process fence.
    stage = "UI-tested application process identity lookup";
    const pid = await assertIdentity("post-ui-test");
    const postGuiFrame = await capturePostUiFrame(ocr, { sourceCommit: expectedSha, executableSha256: expectedHash }, reopenedPid);
    let offlineCreation;
    if (verifyWorkspacePdf) {
      const queued = await verifyOfflineRestart(pid, offlineCreationScenarios[0]);
      const reopened = await verifyOfflineRestart(queued.pid, offlineCreationScenarios[1]);
      offlineCreation = { queued, reopened };
    }
    return { postGuiFrame, gui: { passed: true, test: "JokoConnectionUITests/testConnectionPageInteractions", sourceCommit: expectedSha, sdkRuntime,
      offlineCreation,
      executableSha256: expectedHash, simulatorUdid: udid, bundleId, pid, screenshotCount, pdfTask, modelPicker, externalImport, pairedDraft, wallpaper, runtimeHandoff,
      terminal, groupPhoto, groupHtml, protectedPdf, diagram, workspaceHtml, computers, privateInput,
      scope: pdfTask ? "Connection-page checks, native terminal output and closure, PDF copy and protected sharing, native diagram pinch and source return, large workspace HTML and isolated website visits, private account verification, paired draft revisions, model favorites, cross-project history import, wallpaper reading appearance, group photos and isolated HTML attachments, the original runtime handoff, two paired computers and phone diagnostic consent."
        : "Connection-page modes, address typing and validation, the local error and cancellation, retained draft, theme changes and selected CONNECT invitation configuration." } };
  } catch (error) {
    uiFailed = true;
    throw error;
  } finally {
    save("gui-local-probe.json", { loopbackOnly: true, localIdentityRequests: requests, unexpectedRequests, progress });
    const closed = new Promise((resolve, reject) => {
      probe.close(error => error ? reject(error) : resolve());
      probe.closeAllConnections();
    });
    const [probeResult] = await Promise.allSettled([closed]);
    uiProbeClosed = probeResult.status === "fulfilled";
    if (!uiFailed && probeResult.status === "rejected") {
      stage = "UI-test loopback cleanup";
      throw probeResult.reason;
    }
  }
}
async function capturePostUiFrame(ocr, identity, expectedPid) {
  // Keep a separate raw framebuffer after XCTest has finished. A capture or
  // OCR failure is diagnostic data; preserve the original test and its budget.
  const receipt = { sourceCommit: identity.sourceCommit, executableSha256: identity.executableSha256,
    simulatorUdid: udid, bundleId, expectedPid, screenshotCaptured: false, ocrSucceeded: false,
    perCommandTimeoutMs: 10_000 };
  if (observationDeadlineAt - Date.now() < 60_000) {
    receipt.skippedForOperationDeadline = true;
    save("post-gui-capture.json", receipt);
    return receipt;
  }
  try {
    const image = join(evidence, "post-gui.png");
    await command("xcrun", ["simctl", "io", udid, "screenshot", "--type=png", image], { timeout: 10_000 });
    const bytes = readFileSync(image);
    if (!bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))) throw new Error("Invalid framebuffer capture.");
    receipt.screenshotCaptured = true;
    receipt.screenshot = { file: "post-gui.png", bytes: bytes.length, sha256: await hashFile(image) };
    save("post-gui-screen.json", JSON.parse(await command(ocr, [image], { timeout: 10_000 })));
    receipt.ocrSucceeded = true;
  } catch (error) {
    receipt.observationFailed = true;
    receipt.cancelled = abort.signal.aborted;
    if (abort.signal.aborted) throw error;
  } finally {
    save("post-gui-capture.json", receipt);
  }
  return receipt;
}
async function cleanup(workspacePdf) {
  const errors = [];
  let simulatorCleanup = udid ? "unconfirmed" : "not_created";
  const ownedMetroPid = metro?.pid;
  const metroCleanup = ownedMetroPid === undefined ? undefined : await stopOwnedMetroGroup(signal => process.kill(-ownedMetroPid, signal));
  if (metroCleanup && !metroCleanup.gone) {
    errors.push("Owned Metro group did not terminate.");
  }
  if (udid) {
    try {
      const listing = JSON.parse(await command("xcrun", ["simctl", "list", "devices", "--json"], { cleanup: true }));
      const owned = Object.values(listing.devices).flat().find(device => device.udid === udid);
      if (owned && owned.name !== deviceName) throw new Error("The created Simulator identity changed; refusing cleanup.");
      if (owned) {
        if (bundleId && owned.state === "Booted") await command("xcrun", ["simctl", "terminate", udid, bundleId], { cleanup: true }).catch(() => undefined);
        if (owned.state === "Booted") await command("xcrun", ["simctl", "shutdown", udid], { cleanup: true });
        await command("xcrun", ["simctl", "delete", udid], { cleanup: true });
        simulatorCleanup = "deleted";
      } else simulatorCleanup = "already_absent";
    } catch (error) { errors.push(error.message); }
  }
  let pdfFixtureClosed = null;
  if (workspacePdf !== undefined) {
    try { await workspacePdf.close(); pdfFixtureClosed = true; }
    catch (error) { pdfFixtureClosed = false; errors.push(error.message); }
  }
  if (evidence && (uiProbeClosed !== undefined || workspacePdf !== undefined)) {
    save("gui-cleanup-receipt.json", { probeClosed: uiProbeClosed ?? null, pdfFixtureClosed });
  }
  if (evidence) save("cleanup.json", { simulatorUdid: udid, simulatorName: deviceName, ownedMetroPid, metroCleanup,
    simulatorCleanup, deletedOnlyCreatedSimulator: simulatorCleanup === "deleted" || simulatorCleanup === "already_absent", errors });
  clearTimeout(deadline); process.removeListener("SIGINT", stop); process.removeListener("SIGTERM", stop);
  return errors;
}

async function startOwnedSimulator(applicationIdentity) {
  await recordHostResources("before-simulator");
  stage = "owned Simulator creation";
  const runtimes = JSON.parse(await command("xcrun", ["simctl", "list", "runtimes", "--json"],
    { startupLabel: "list-ios-runtimes" })).runtimes.filter(runtime => runtime.isAvailable
    && runtime.identifier.startsWith("com.apple.CoreSimulator.SimRuntime.iOS-"));
  runtimes.sort((left, right) => right.version.localeCompare(left.version, undefined, { numeric: true }));
  const runtime = runtimes[0]; if (!runtime) throw new Error("No available iOS Simulator runtime is installed.");
  const types = JSON.parse(await command("xcrun", ["simctl", "list", "devicetypes", "--json"],
    { startupLabel: "list-device-types" })).devicetypes;
  const devices = JSON.parse(await command("xcrun", ["simctl", "list", "devices", "available", "--json"],
    { startupLabel: "list-available-devices" })).devices[runtime.identifier] ?? [];
  const template = devices.find(device => device.name.startsWith("iPhone"));
  const type = verifyNarrowPartnerDirectory
    ? types.find(type => type.identifier === "com.apple.CoreSimulator.SimDeviceType.iPhone-16e")
    : types.find(type => type.identifier === template?.deviceTypeIdentifier || type.name === template?.name)
      ?? types.find(type => type.name === "iPhone 16") ?? types.find(type => type.name === "iPhone 15");
  if (!type) throw new Error("No compatible iPhone Simulator device type is available.");
  deviceName = `joko-ci-${process.env.GITHUB_RUN_ID ?? "runtime"}-${randomUUID().slice(0, 8)}`;
  const created = await command("xcrun", ["simctl", "create", deviceName, type.identifier, runtime.identifier],
    { startupLabel: "create-owned-simulator" });
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu.test(created)) throw new Error("Simulator creation returned no exact UDID.");
  udid = created;
  save("identity.json", { ...applicationIdentity,
    simulatorUdid: udid, simulatorName: deviceName, runtime: runtime.identifier, deviceType: type.identifier,
    architecture: process.arch === "arm64" ? "arm64" : "x86_64", xcode: await command("xcodebuild", ["-version"]) });
  await command("xcrun", ["simctl", "boot", udid], { startupLabel: "boot-owned-simulator" });
  // Fresh CI devices can still be migrating at the old 3-minute cutoff. Full
  // GUI runs own this same device through cold boot within the existing 15m
  // observation deadline; the short startup-only diagnostic keeps its budget.
  await command("xcrun", ["simctl", "bootstatus", udid, "-b"], {
    timeout: startupDiagnosticsOnly ? 180_000 : 600_000, startupLabel: "wait-owned-boot"
  });
  await recordHostResources("after-bootstatus");
  stage = "owned Simulator appearance confirmation";
  const startupState = { scope: "simulator-startup-command-probe", simulatorUdid: udid,
    noApplicationInstalled: true, noAppGuiSuccessClaimed: true,
    framebufferReadiness: { attempts: 1, passed: false } };
  save("startup-state.json", startupState);
  const framebufferTimeout = startupDiagnosticsOnly ? 30_000 : 90_000;
  try {
    startupState.framebuffer = await captureStartupFramebuffer("pre-appearance.png", "capture-pre-appearance-framebuffer", framebufferTimeout);
  } catch (error) {
    const receipt = startupCommandReceipts.at(-1);
    if (abort.signal.aborted || receipt?.step !== "capture-pre-appearance-framebuffer" || receipt.result !== "failed"
      || receipt.killed !== true || receipt.signal !== "SIGTERM" || receipt.cancelled !== false) throw error;
    // The owned framebuffer can become usable after bootstatus has exited. Keep
    // the first deadline receipt and allow only one fresh, equally bounded probe.
    startupState.framebufferReadiness.attempts = 2;
    save("startup-state.json", startupState);
    startupState.framebuffer = await captureStartupFramebuffer("pre-appearance.png", "retry-pre-appearance-framebuffer", framebufferTimeout);
  }
  startupState.framebufferReadiness.passed = true;
  save("startup-state.json", startupState);
  const initialAppearance = await readAppearance("read-initial-appearance");
  Object.assign(startupState, { initialAppearance, appearanceWriteRequired: initialAppearance !== "light" });
  save("startup-state.json", startupState);
  if (initialAppearance !== "light") {
    await command("xcrun", ["simctl", "ui", udid, "appearance", "light"], { startupLabel: "set-light-appearance" });
  }
  const finalAppearance = initialAppearance === "light" ? initialAppearance : await readAppearance("read-final-appearance");
  Object.assign(startupState, { finalAppearance, passed: finalAppearance === "light" });
  save("startup-state.json", startupState);
  if (finalAppearance !== "light") throw new Error("The owned Simulator appearance readback is not light.");
  await recordHostResources("simulator-ready");
}

async function captureStartupFramebuffer(file, startupLabel, timeout = 30_000) {
  const image = join(evidence, file);
  if (existsSync(image)) unlinkSync(image);
  await command("xcrun", ["simctl", "io", udid, "screenshot", "--type=png", image], { startupLabel, timeout });
  if (!readFileSync(image).subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
    throw new Error("The owned Simulator did not produce a PNG framebuffer capture.");
  }
  return { file, sha256: await hashFile(image) };
}

async function readAppearance(startupLabel) {
  // The full run can still be CPU-bound after a successful first framebuffer.
  // Keep the short diagnostic's original deadline and require real readback.
  const timeout = startupDiagnosticsOnly ? 30_000 : 90_000;
  const appearance = await command("xcrun", ["simctl", "ui", udid, "appearance"], { startupLabel, timeout });
  if (!["light", "dark", "unknown", "unsupported"].includes(appearance)) {
    throw new Error("The owned Simulator returned an unrecognized appearance value.");
  }
  const receipt = startupCommandReceipts.at(-1);
  if (receipt?.step !== startupLabel || receipt.result !== "passed") throw new Error("The appearance command receipt identity changed.");
  receipt.observedAppearance = appearance;
  save("startup-command-receipts.json", { commands: startupCommandReceipts });
  return appearance;
}

async function main() {
  let result, workspacePdf;
  try {
    if (process.platform !== "darwin") throw new Error("The real Simulator runtime check requires macOS and Xcode.");
    if (process.argv.length > 2 && !startupDiagnosticsOnly) throw new Error("Unknown iOS runtime observation mode.");
    const output = process.env.JOKO_IOS_RUNTIME_EVIDENCE_DIR, appInput = process.env.JOKO_IOS_SIMULATOR_APP_PATH;
    if (!output || !isAbsolute(output)) throw new Error("An absolute evidence path is required.");
    evidence = resolve(output); mkdirSync(evidence, { recursive: true });
    if (startupDiagnosticsOnly) {
      const sourceCommit = await command("git", ["rev-parse", "HEAD"]);
      await startOwnedSimulator({ sourceCommit, scope: "simulator-startup-command-probe", noApplicationInstalled: true });
      stage = "owned Simulator framebuffer capture";
      const framebuffer = await captureStartupFramebuffer("simulator-startup.png", "capture-simulator-springboard");
      const identity = JSON.parse(readFileSync(join(evidence, "identity.json"), "utf8"));
      result = { passed: true, sourceCommit: identity.sourceCommit, simulatorUdid: udid,
        scope: "simulator-startup-command-probe", screenshot: framebuffer.file, screenshotSha256: framebuffer.sha256,
        noApplicationInstalled: true, noAppGuiSuccessClaimed: true,
        limits: ["Only owned Simulator creation, boot, bootstatus, appearance and framebuffer capture were executed. No Joko application, Metro, XCTest or device interaction was tested."] };
      return;
    }
    if (!appInput || !isAbsolute(appInput)) throw new Error("An absolute compiled Simulator .app path is required.");
    const app = realpathSync(appInput);
    const info = JSON.parse(await command("plutil", ["-convert", "json", "-o", "-", join(app, "Info.plist")]));
    const config = JSON.parse(readFileSync(join(root, "apps/mobile/app.json"), "utf8")).expo;
    bundleId = info.CFBundleIdentifier; executable = info.CFBundleExecutable;
    if (bundleId !== config.ios.bundleIdentifier || !/^[A-Za-z0-9_-]+$/u.test(executable ?? "")
      || info.CFBundlePackageType !== "APPL" || !info.CFBundleSupportedPlatforms?.includes("iPhoneSimulator")) {
      throw new Error("The compiled app is not the exact configured Joko Simulator application.");
    }
    const binary = join(app, executable), architecture = process.arch === "arm64" ? "arm64" : "x86_64";
    if (!(await command("lipo", ["-archs", binary])).split(/\s+/u).includes(architecture)) throw new Error("The Simulator binary does not contain this runner's architecture.");
    const applicationIdentity = {
      sourceCommit: await command("git", ["rev-parse", "HEAD"]), bundleId, executable, compiledApp: app,
      executableSha256: await hashFile(binary),
      startupBinding: "Debug RCT_jsLocation points to the owned same-checkout Metro; no development-client DeepLink is used."
    };
    save("identity.json", { ...applicationIdentity, architecture });
    const ocr = join(evidence, "screen-text");
    stage = "screen observer compilation";
    await command("xcrun", ["swiftc", join(root, "scripts/ci/mobile-ios-screen-text.swift"), "-framework", "Vision", "-o", ocr],
      { timeout: 60_000, startupLabel: "compile-screen-observer" });
    // Finish the cold graph before boot starts competing for CPU and memory.
    // Both native launches reuse this Metro process and its compiled graph.
    stage = "same-checkout Metro startup";
    await recordHostResources("before-metro");
    const port = await freePort();
    startMetro(port);
    const origin = await waitForMetro(port), metroLocation = new URL(origin).host;
    stage = "same-checkout iOS bundle compilation";
    await compileIosBundle(origin, bundleId);
    await startOwnedSimulator(applicationIdentity);
    stage = "owned application installation";
    const { container, installation } = await installOwnedApplication(app);
    installedExecutable = realpathSync(join(container, executable));
    if (await hashFile(installedExecutable) !== applicationIdentity.executableSha256) throw new Error("The installed app bytes do not match the compiled artifact.");
    installation.installedExecutableVerified = true;
    save("installation-state.json", installation);
    stage = "first native launch";
    const firstStartedAt = Date.now(), firstPid = await launch(metroLocation, applicationIdentity.executableSha256);
    preInputApplication = { pid: firstPid, startedAt: firstStartedAt };
    const first = await observe("first-launch", firstPid, ocr);
    preInputApplication = undefined;
    stage = "explicit app termination";
    await sim("terminate", udid, bundleId);
    for (let count = 0; count < 20 && await alive(firstPid); count++) await delay(250, undefined, { signal: abort.signal });
    if (await alive(firstPid)) throw new Error("The first app occurrence did not terminate.");
    let photoImport;
    if (verifyWorkspacePdf) {
      stage = "owned Photos fixture preparation";
      photoImport = await prepareWallpaperPhoto(udid).catch(() => ({ result: "failed" }));
      abort.signal.throwIfAborted();
    }
    stage = "native reopen";
    const reopenedStartedAt = Date.now(), reopenedPid = await launch(metroLocation, applicationIdentity.executableSha256);
    preInputApplication = { pid: reopenedPid, startedAt: reopenedStartedAt };
    const reopened = await observe("reopened", reopenedPid, ocr);
    preInputApplication = undefined;
    if (verifyWorkspacePdf) {
      // The paired task is needed by XCTest. Finish the cold launches before starting its service and native model process.
      stage = "owned workspace PDF task preparation";
      workspacePdf = startWorkspacePdfFixture();
      await workspacePdf.ready();
    }
    const identity = JSON.parse(readFileSync(join(evidence, "identity.json"), "utf8"));
    const { postGuiFrame, gui } = await runConnectionUiTests(app, metroLocation, identity.sourceCommit, identity.executableSha256, reopenedPid, info.MinimumOSVersion,
      workspacePdf, photoImport, ocr);
    assertNoNativeModuleError(readFileSync(join(evidence, "metro.log"), "utf8"));
    result = { passed: true, sourceCommit: await command("git", ["rev-parse", "HEAD"]), bundleId, simulatorUdid: udid,
      observations: [first, reopened], firstProcessTerminated: true, gui, postGuiFrame,
      scope: gui.pdfTask ? "Actual iOS Simulator startup/reopen, connection-page checks and paired workspace PDF selection and clipboard paste on the same application bytes."
        : "Actual iOS Simulator startup/reopen plus XCTest connection-page taps, typing, local error and cancellation, draft retention and theme changes on the same application bytes.",
      limits: ["Connection-page failure and pairing fixtures use owned loopback servers. Physical devices, signed IPAs and APNs are outside this check.",
        "Simulator does not exercise the physical device's first local network privacy permission."] };
  } catch (error) {
    if (evidence) {
      save("failure.json", { stage, message: error.message, simulatorUdid: udid, bundleId,
        scope: startupDiagnosticsOnly ? "simulator-startup-command-probe" : "joko-app-runtime-and-gui", noGuiSuccessClaimed: true });
      await recordHostResources("failed-operation").catch(() => undefined);
      if (udid && !pdfPairingFormActive) await command("xcrun", ["simctl", "io", udid, "screenshot", "--type=png", join(evidence, "failure.png")], { cleanup: true }).catch(() => undefined);
      const diagnostics = await collectRuntimeFailureDiagnostics({ bundleId, executable, installedExecutable,
        simulatorUdid: udid, startedAt: observationStartedAt,
        startup: ["first native launch", "native reopen"].includes(stage) ? preInputApplication : undefined }).catch(() => ({ collectionFailed: true }));
      save("runtime-failure-diagnostics.json", diagnostics);
    }
    throw error;
  } finally {
    const errors = await cleanup(workspacePdf);
    if (result && errors.length === 0) {
      save("result.json", result);
      process.stdout.write(startupDiagnosticsOnly ? "Owned Simulator startup commands and framebuffer capture passed; no application GUI was tested.\n"
        : "Actual Joko Simulator startup, reopen and connection-page UI operations passed.\n");
      if (result.gui?.pdfTask?.passed) process.stdout.write("An actual paired task copied Quartz from its original workspace PDF and pasted Quartz into the same task.\n");
      if (result.gui?.terminal?.passed) process.stdout.write("The paired device produced the exact PTY reply with one create, one write and one close.\n");
      if (result.gui?.modelPicker?.passed) process.stdout.write("Both native model pickers showed provider-scoped favorites. Confirming the fast medium favorite changed only the paired task and started no run.\n");
      if (result.gui?.pairedDraft?.passed) process.stdout.write("The original native editor applied two consecutive paired drafts and a clear, then wrote back without starting a Run.\n");
      if (result.gui?.externalImport?.passed) process.stdout.write("Native history import required confirmation, displayed progress, and opened the original Codex task from the two-project batch.\n");
    }
    else if (result) throw new Error("Simulator observations passed but owned cleanup failed; see cleanup.json.");
  }
}
await main().catch(error => { process.stderr.write(`iOS Simulator runtime observation failed: ${error.message}\n`); process.exitCode = 1; });
