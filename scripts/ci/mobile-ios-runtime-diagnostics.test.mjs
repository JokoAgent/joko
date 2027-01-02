import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertNoNativeModuleError, isSimulatorStartupTimeout, isUiRunnerAccessibilityStartupFailure, locateInstalledSimulatorApplication, locateSimulatorApplicationProcess, parseCrashReport,
  computerPhases, computerScreenshots, computerVerified, offlineCreationScenarios, offlineCreationVerified,
  privateInputPhases, privateInputReceipt, privateInputScreenshots, privateInputVerified, readSharedLoginQr,
  partnerWallpaperScreenshots, partnerWallpaperVerified,
  groupPhotoScreenshots, groupPhotoVerified, pairedDraftScreenshots, pairedDraftVerified, terminalScreenshots, terminalVerified,
  groupHtmlScreenshots, groupHtmlVerified,
  workspaceHtmlPhases, workspaceHtmlScreenshots, workspaceHtmlVerified,
  parseVirtualMemory, prepareSimulatorService, projectIconChanges, projectOwnedCrash, projectOwnedStartupLogs, readUiTestSummary,
  recoverSimulatorApplicationLaunch, requireSimulatorApplicationContainer, stopOwnedMetroGroup, stopOwnedPdfFixtureProcess, summarizeProcesses } from "./mobile-ios-runtime-diagnostics.mjs";

test("requires both cold starts, blocked dials, actual queued rows and the same pairing's sole first message", () => {
  const expected = [
    ["testQueueOfflineTask", ["offline-queue", "offline-queued"], ["offline-creation-queued"]],
    ["testResumeOfflineTask", ["offline-reopen", "offline-reopened", "offline-sent", "offline-read"],
      ["offline-creation-reopened", "offline-creation-original-input"]]
  ];
  assert.deepEqual(offlineCreationScenarios, expected.map(([test, phases, frames]) => ({ test, phases, frames })));
  for (const [test, verified, frames] of expected) {
    const steps = frames.map(name => ({ name, screenshotExported: true, sha256: "1".repeat(64) }));
    const summary = { result: "Passed", passedTests: 1, failedTests: 0, skippedTests: 0 };
    const receipt = { test, verified, steps, previousPid: 121, pid: 137, blockedAttempts: 1, summary, testExitSucceeded: true };
    assert.equal(offlineCreationVerified(receipt), true);
    for (const change of [{ pid: 121 }, { test: "testConnectionPageInteractions" }, { blockedAttempts: 0 },
      { summary: { ...summary, skippedTests: 1 } }, { testExitSucceeded: false }, { verified: verified.slice(0, -1) },
      { steps: steps.slice(1) }, { steps: steps.map(step => ({ ...step, screenshotExported: false })) }]) {
      assert.equal(offlineCreationVerified({ ...receipt, ...change }), false);
    }
  }
});

test("keeps only controlled icon request and readback values from this installation during GUI execution", () => {
  const start = Date.now(), end = start + 10_000;
  const owner = { start, end, installedExecutable: "/private/ios/simulator/owned/App/Joko.app/Joko", simulatorUdid: "owned" };
  const entry = { subsystem: "app.joko.mobile", category: "icon-selection", processImagePath: "/ios/simulator/owned/App/Joko.app/Joko",
    timestamp: new Date(end).toISOString(), eventMessage: "icon rejected 0 3 0 35" };
  assert.deepEqual(projectIconChanges([entry, { ...entry, eventMessage: "icon read 0 0 0 0" }], owner), [
    { phase: "rejected", requested: "default", actual: "portrait", state: 0, code: 35 },
    { phase: "read", requested: "default", actual: "default", state: 0, code: 0 }
  ]);
  assert.deepEqual(projectIconChanges([{ ...entry, timestamp: new Date(start - 1).toISOString() },
    { ...entry, eventMessage: "icon rejected 0 3 0 35 private" }, { ...entry, processImagePath: "/other/Joko.app/Joko" },
    { ...entry, category: "unrelated" }, { ...entry, eventMessage: "icon read 7 0 0 0" }], owner), []);
});

test("binds the login share preview to the unique original JPEG from the owned app container", async t => {
  const container = await mkdtemp(join(tmpdir(), "joko-ios-qr-"));
  t.after(() => rm(container, { recursive: true, force: true }));
  const cache = join(container, "Library", "Caches", "joko-input-handoff-qr");
  await mkdir(cache, { recursive: true });
  const name = "qr-34ad5186-832b-4ad0-8544-f941cc56bea6.jpg";
  const hash = data => createHash("sha256").update(data).digest("hex");
  const digest = hash("original");
  const read = () => readSharedLoginQr(container, digest, async path => hash(await readFile(path)));
  assert.equal(await read(), undefined);
  await writeFile(join(cache, name), "different");
  assert.equal(await read(), undefined);
  await writeFile(join(cache, name), "original");
  assert.deepEqual(await read(), { name, digest });
  await writeFile(join(cache, name.replace("34ad", "90dc")), "original");
  assert.equal(await read(), undefined);
});

test("exports only verification outcomes and the ordinary login image digest", () => {
  const challenge = { phase: "checked", requestId: "private", digest: "ab".repeat(32), url: "private", error: "private" };
  assert.deepEqual(privateInputReceipt({ ...challenge, verified: true }), { verified: true });
  assert.deepEqual(privateInputReceipt({ ...challenge, verified: false, failure: "private" }), { verified: false, failure: "fixture-error" });
  for (const failure of ["scope-changed", "request-changed", "check-timeout", "unexpected-check", "end-timeout", "runs-changed"]) {
    assert.deepEqual(privateInputReceipt({ ...challenge, failure }), { verified: false, failure });
  }
  assert.deepEqual(privateInputReceipt({ ...challenge, phase: "login", verified: true }), { verified: true, digest: challenge.digest });
  assert.deepEqual(privateInputReceipt({ ...challenge, phase: "login", verified: true, digest: [challenge.digest] }), { verified: true });
});

test("requires the original task's private challenge, one check and confirmed cancellation on iOS", () => {
  const digest = "f1".repeat(32);
  const observations = { start: { verified: true }, checked: { verified: true }, cancelled: { verified: true },
    login: { verified: true, digest }, returned: { verified: true, digest } };
  const names = ["private-input-open", "private-input-checked", "private-input-cancelled", "login-qr-chooser", "login-qr-returned"];
  const steps = names.map(name => ({ name, screenshotExported: true }));
  assert.deepEqual(privateInputPhases, Object.keys(observations));
  assert.deepEqual(privateInputScreenshots, names);
  assert.equal(privateInputVerified(observations, steps), true);
  assert.equal(privateInputVerified({ ...observations, returned: { verified: true, digest: "ff".repeat(32) } }, steps), false);
  assert.equal(privateInputVerified({ ...observations, login: { verified: true }, returned: { verified: true } }, steps), false);
  for (const phase of privateInputPhases) {
    assert.equal(privateInputVerified({ ...observations, [phase]: { verified: false } }, steps), false);
  }
  for (const name of names) {
    assert.equal(privateInputVerified(observations, steps.filter(step => step.name !== name)), false);
  }
});

test("requires every paired iOS observation, plugin screen frame, shortcut transition and original ledger", () => {
  const receipts = { verified: ["prepare", "pair", "catalog-interrupt", "catalog-restore", "catalog-recovered", "catalog-browsed", "view", "prompt", "request", "record", "share", "screen-occupied", "screen-released",
    "shortcut-ready", "shortcut-closed", "favorite-prepare", "favorite-cancelled", "favorite-saved", "favorite-removed",
    "worker-configured", "worker-remembered",
    "branch-prepare", "branch-switched", "branch-restored", "branch-child-default", "branch-root-default", "branch-child-override", "branch-source", "branch-synced", "branch-reset", "checkout-prepare", "checkout-read",
    "automation-prepare", "automation-paired", "automation-original", "automation-returned",
    "automation-discarded", "invitations", "withdrawn", "member-note"], sha256: "a".repeat(64) };
  const steps = ["usage-all", "usage-source", "usage-automatic", "usage-widget-sources",
    "extensions-all", "extensions-unavailable", "extensions-restored", "extensions-market", "extension-source",
    "diagnostics-recording", "diagnostics-shared", "plugin-screen-preview", "plugin-screen-controlled", "shortcut-guide",
    "shortcut-blue", "shortcut-gold", "shortcut-minimized", "shortcut-restored", "group-favorite-menu", "group-favorite-saved",
    "group-favorite-filter", "group-favorite-removed", "worker-configured", "worker-remembered", "branch-switched", "branch-restored", "branch-child-default", "branch-root-default", "branch-child-override", "branch-on-demand", "branch-source", "branch-synced", "checkout-tree", "checkout-notes",
    "automation-original", "automation-returned", "account-invitations", "account-withdrawn",
    "account-member-note"].map(name => ({ name, screenshotExported: true }));
  const widget = { verified: true };
  assert.deepEqual(computerPhases, receipts.verified);
  assert.deepEqual(computerScreenshots, steps.map(item => item.name));
  assert.equal(computerVerified(receipts, widget, steps), true);
  assert.equal(computerVerified(receipts, { verified: false }, steps), false);
  assert.equal(computerVerified({ ...receipts, sha256: "a" }, widget, steps), false);
  for (const phase of receipts.verified) {
    const verified = receipts.verified.map(value => value === phase ? "other" : value);
    assert.equal(computerVerified({ ...receipts, verified }, widget, steps), false);
  }
  for (const missing of steps) {
    assert.equal(computerVerified(receipts, widget, steps.map(step => ({ ...step, screenshotExported: step !== missing }))), false);
  }
});

test("requires two verified iOS Partners and every wallpaper state on the original device", () => {
  const owners = { verified: "true", asterId: "a", berylId: "b" };
  const steps = ["partner-wallpaper-dynamic", "partner-wallpaper-independent", "partner-wallpaper-reopened",
    "partner-wallpaper-follow"].map(name => ({ name, screenshotExported: true }));
  assert.deepEqual(partnerWallpaperScreenshots, steps.map(step => step.name));
  assert.equal(partnerWallpaperVerified(owners, steps), true);
  for (const invalid of [undefined, { verified: "false" }, { asterId: "" }, { berylId: " " }, { berylId: "a" }]) {
    assert.equal(partnerWallpaperVerified(invalid && { ...owners, ...invalid }, steps), false);
  }
  for (const missing of steps) {
    assert.equal(partnerWallpaperVerified(owners, steps.map(step => ({ ...step, screenshotExported: step !== missing }))), false);
  }
});

test("requires both original iOS groups, avatar digests, screenshots and verified resets", () => {
  const steps = ["local-group-photo", "network-group-photo"].map(name => ({ name, screenshotExported: true }));
  assert.deepEqual(groupPhotoScreenshots, steps.map(item => item.name));
  const receipts = { prepare: { verified: "true", localId: "one", networkId: "two" } };
  for (const kind of ["local", "network"]) {
    receipts[kind + "-set"] = { verified: "true", digest: "a".repeat(64) };
    receipts[kind + "-reset"] = { verified: "true" };
  }
  assert.equal(groupPhotoVerified(receipts, steps), true);
  for (const key of Object.keys(receipts)) assert.equal(groupPhotoVerified({ ...receipts, [key]: undefined }, steps), false);
  for (const step of steps) assert.equal(groupPhotoVerified(receipts, [step]), false);
  for (const kind of ["local", "network"]) {
    assert.equal(groupPhotoVerified({ ...receipts, prepare: { ...receipts.prepare, [kind + "Id"]: "" } }, steps), false);
    assert.equal(groupPhotoVerified({ ...receipts, [kind + "-set"]: { verified: "true", digest: "abc" } }, steps), false);
  }
});

test("requires large iOS workspace HTML, the refreshed chapter and a credential-free website round trip", () => {
  const first = { verified: "true", digest: "a1".repeat(32), chapter: "b2".repeat(32), entryBytes: "2100130",
    chapterBytes: "2100100", visits: "0", privateHeaders: "0" };
  const revised = { ...first, chapter: "c3".repeat(32), chapterBytes: "2100110" };
  const site = { ...revised, port: "55323" };
  const observations = { "guide-prepare": first, "guide-revise": revised, "guide-website": site, "guide-closed": { ...site, visits: "1" } };
  const steps = ["guide-link", "guide-chapter", "guide-back", "guide-forward", "guide-refreshed",
    "guide-website", "guide-pasted", "guide-returned"].map(name => ({ name, screenshotExported: true }));
  assert.deepEqual(workspaceHtmlPhases, Object.keys(observations));
  assert.deepEqual(workspaceHtmlScreenshots, steps.map(item => item.name));
  assert.equal(workspaceHtmlVerified(observations, steps), true);
  for (const phase of workspaceHtmlPhases) {
    assert.equal(workspaceHtmlVerified({ ...observations, [phase]: undefined }, steps), false);
    for (const change of [{ verified: "false" }, { entryBytes: "2097152" }, { chapterBytes: "2097152" },
      { digest: "44".repeat(32) }, { privateHeaders: "1" }, { visits: phase === "guide-closed" ? "0" : "1" }]) {
      assert.equal(workspaceHtmlVerified({ ...observations, [phase]: { ...observations[phase], ...change } }, steps), false);
    }
  }
  assert.equal(workspaceHtmlVerified({ ...observations, "guide-prepare": revised }, steps), false);
  for (const change of [{ chapter: first.chapter }, { port: "55324" }, { chapterBytes: first.chapterBytes }]) {
    assert.equal(workspaceHtmlVerified({ ...observations, "guide-closed": { ...observations["guide-closed"], ...change } }, steps), false);
  }
  for (const missing of steps) {
    assert.equal(workspaceHtmlVerified(observations, steps.map(step => ({ ...step, screenshotExported: step !== missing }))), false);
  }
});

test("requires both original iOS group HTML attachments, the pasted source and all six isolated viewer frames", () => {
  const steps = ["group-html-inline", "group-html-pasted", "group-html-paged", "group-html-source", "group-html-rendered", "group-html-reopened"]
    .map(name => ({ name, screenshotExported: true }));
  assert.deepEqual(groupHtmlScreenshots, steps.map(item => item.name));
  const files = { verified: "true", groupId: "room", inline: "b".repeat(64), paged: "a".repeat(64),
    inlineBytes: "300", pagedBytes: "2100300", pixelRequests: "0" };
  const observations = { prepare: { verified: "true", localId: "room" }, "html-prepare": files, "html-closed": { ...files } };
  assert.equal(groupHtmlVerified(observations, steps), true);
  for (const phase of Object.keys(observations)) assert.equal(groupHtmlVerified({ ...observations, [phase]: undefined }, steps), false);
  for (const change of [{ verified: "false" }, { groupId: "other" }, { inline: files.paged }, { paged: "short" },
    { inlineBytes: "1048576" }, { pagedBytes: "2097152" }, { pixelRequests: "1" }]) {
    const changed = { ...files, ...change };
    assert.equal(groupHtmlVerified({ ...observations, "html-prepare": changed, "html-closed": changed }, steps), false);
  }
  for (const change of [{ inline: "c".repeat(64) }, { paged: "d".repeat(64) }, { pagedBytes: "2100301" }, { pixelRequests: "1" }]) {
    assert.equal(groupHtmlVerified({ ...observations, "html-closed": { ...files, ...change } }, steps), false);
  }
  for (const missing of steps) {
    assert.equal(groupHtmlVerified(observations, steps.map(step => ({ ...step, screenshotExported: step !== missing }))), false);
  }
});

test("requires the original iOS PTY frames and a single ordered create, write and close", () => {
  const steps = ["11-device-terminal-original-output", "11-device-terminal-ended"].map(name => ({ name, screenshotExported: true }));
  assert.deepEqual(terminalScreenshots, steps.map(item => item.name));
  const ok = method => [{ method }, { method, status: 200 }];
  const requests = [...ok("CreateDeviceTerminal"), { method: "WatchDeviceTerminal" }, ...ok("ClaimDeviceTerminalView"),
    ...ok("ResizeDeviceTerminal"), ...ok("WriteDeviceTerminal"), ...ok("CloseDeviceTerminal")];
  assert.equal(terminalVerified(requests, steps), true);
  for (const step of steps) assert.equal(terminalVerified(requests, steps.filter(item => item !== step)), false);
  for (const row of requests.filter(row => row.method !== "ResizeDeviceTerminal" && (row.status || row.method === "WatchDeviceTerminal"))) {
    assert.equal(terminalVerified(requests.filter(item => item !== row), steps), false);
  }
  for (const method of ["CreateDeviceTerminal", "WriteDeviceTerminal", "CloseDeviceTerminal"]) {
    assert.equal(terminalVerified([...requests, ...ok(method)], steps), false);
    assert.equal(terminalVerified(requests.map(row => row.method === method && row.status ? { ...row, status: 403 } : row), steps), false);
  }
  assert.equal(terminalVerified([...requests.slice(-2), ...requests.slice(0, -2)], steps), false);
});

test("requires both iOS clears, Back, restoration, the first keyboard tap and every paired draft revision", () => {
  const steps = ["first", "second", "routes", "cleared", "home", "restored", "first-tap", "reply-cleared"]
    .map(phase => ({ name: `13-paired-draft-${phase}`, screenshotExported: true }));
  const observations = Object.fromEntries(["first", "second", "routes", "clear", "reply", "clear-reply"].map(phase => [phase, { verified: true }]));
  assert.deepEqual(pairedDraftScreenshots, steps.map(step => step.name));
  assert.equal(pairedDraftVerified(observations, steps), true);
  for (const step of steps) assert.equal(pairedDraftVerified(observations, steps.filter(item => item !== step)), false);
  for (const phase of Object.keys(observations)) {
    assert.equal(pairedDraftVerified({ ...observations, [phase]: { verified: false } }, steps), false);
  }
});

test("repeats the same Simulator service read only once after its exact command timeout", async () => {
  const timeout = Object.assign(new Error("timed out"), { code: "ETIMEDOUT", status: null, signal: "SIGTERM" });
  const rejected = Object.assign(new Error("list failed"), { status: 1, signal: null });
  for (const [responses, results, failure] of [
    [[undefined], ["passed"], undefined],
    [[timeout, undefined], ["timed_out", "passed"], undefined],
    [[timeout, timeout], ["timed_out", "timed_out"], timeout],
    [[rejected], ["failed"], rejected]
  ]) {
    const receipts = [];
    let calls = 0;
    const operation = prepareSimulatorService((binary, args, options) => {
      assert.equal(binary, "xcrun");
      assert.deepEqual(args, ["simctl", "list", "runtimes", "--json"]);
      assert.deepEqual(options, { timeout: 120_000, stdio: "ignore" });
      assert.equal(receipts.length, calls);
      assert.ok(calls < responses.length);
      const response = responses[calls++];
      if (response) throw response;
    }, async receipt => { receipts.push(receipt); });
    if (failure) await assert.rejects(operation, error => error === failure);
    else await operation;
    assert.deepEqual(receipts.map(({ attempt, result }) => [attempt, result]), results.map((result, index) => [index + 1, result]));
    assert.ok(receipts.every(receipt => receipt.timeoutMs === 120_000 && receipt.elapsedMs >= 0));
    assert.equal(calls, responses.length);
  }
});

test("preserves the Apple UI execution timeout when the result bundle is incomplete", async () => {
  const execution = new Error("Apple UI-test execution timed out after 300000 ms.");
  const unreadable = new Error("Info.plist does not exist");
  const readIncomplete = async () => { throw unreadable; };
  await assert.rejects(readUiTestSummary(readIncomplete, execution), {
    message: `${execution.message} The xcresult summary was unavailable.`,
    cause: unreadable
  });
  await assert.rejects(readUiTestSummary(readIncomplete), error => error === unreadable);
  await assert.rejects(readUiTestSummary(async () => "{", execution), { message: /execution timed out/u });
  assert.deepEqual(await readUiTestSummary(async () => '{"result":"Failed"}', execution), { result: "Failed" });
});

test("confirms owned Metro group absence after both graceful and forced shutdown", async () => {
  for (const forceCode of [undefined, "EPERM"]) {
    const signals = [];
    let forced = false, probes = 0;
    const result = await stopOwnedMetroGroup(signal => {
      if (signal !== 0) signals.push(signal);
      if (signal === "SIGKILL") {
        forced = true;
        probes = 0;
        if (forceCode) throw Object.assign(new Error(), { code: forceCode });
      }
      if (signal === 0 && ++probes === 3 && (forced || forceCode === undefined)) {
        throw Object.assign(new Error(), { code: "ESRCH" });
      }
    }, async () => {});
    assert.deepEqual(signals, forceCode ? ["SIGTERM", "SIGKILL"] : ["SIGTERM"]);
    assert.equal(result.gone, true);
    if (forceCode) assert.deepEqual(result, { terminate: "sent", afterTerminate: "sent", force: "EPERM", afterForce: "ESRCH", gone: true });
  }
});

test("reports a still-present or unsignalable Metro group with bounded cleanup evidence", async () => {
  for (const code of [undefined, "EPERM"]) {
    let waits = 0;
    const result = await stopOwnedMetroGroup(() => {
      if (code) throw Object.assign(new Error(), { code });
    }, async () => { waits++; });
    const outcome = code ?? "sent";
    assert.deepEqual(result, { terminate: outcome, afterTerminate: outcome, force: outcome, afterForce: outcome, gone: false });
    assert.equal(waits, 40);
  }
});

test("allows the owned PDF fixture to drain after the supervisor disconnects its IPC", { timeout: 12_000 }, async () => {
  const child = spawn(process.execPath, ["-e", 'process.once("disconnect", () => setTimeout(() => {}, 5_500)); process.send("ready");'], {
    stdio: ["ignore", "ignore", "inherit", "ipc"]
  });
  try {
    const [message] = await once(child, "message");
    assert.equal(message, "ready");
    assert.deepEqual(await stopOwnedPdfFixtureProcess(child), { exitCode: 0, signal: null });
    assert.equal(child.connected, false);
    assert.equal(child.exitCode, 0);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
});

function containerLookup(replies) {
  const calls = [], controller = new AbortController();
  const owner = { simulatorUdid: "12345678-1234-1234-1234-123456789ABC", bundleId: "app.joko.mobile", deviceName: "joko-ci-owned" };
  let receipt, current = true, retries = 0;
  return { calls, controller, retire: () => { current = false; }, get retries() { return retries; },
    options: { owner, signal: controller.signal, isCurrent: () => current, getReceipt: () => receipt,
      onRetry: () => { retries++; }, command: async (binary, args, options) => {
        calls.push({ binary, args: [...args], ...options });
        const reply = replies.shift();
        assert.notEqual(reply, undefined, "The lookup issued an unexpected extra query.");
        receipt = { step: options.startupLabel, timeoutMs: options.timeout, elapsedMs: 1,
          result: "passed", exitCode: 0, signal: null, killed: false, cancelled: false,
          stdoutBytes: typeof reply === "string" ? Buffer.byteLength(reply) : 0, ...reply?.receipt };
        if (reply?.error) throw reply.error;
        return reply;
      } } };
}

test("reads only the exact owned application and repeats an empty host reply once", async () => {
  const container = "/Users/runner/Devices/owned/Joko.app";
  for (const replies of [[container], ["", container]]) {
    const lookup = containerLookup([...replies]);
    assert.equal(await locateInstalledSimulatorApplication(lookup.options), container);
    assert.equal(lookup.calls.length, replies.length);
    assert.equal(lookup.retries, replies.length - 1);
    for (const call of lookup.calls) {
      assert.equal(call.binary, "xcrun");
      assert.deepEqual(call.args, ["simctl", "get_app_container", lookup.options.owner.simulatorUdid, "app.joko.mobile", "app"]);
      assert.equal(call.timeout, 30_000);
    }
    assert.deepEqual(lookup.calls.map(call => call.startupLabel),
      replies.length === 1 ? ["locate-installed-application"] : ["locate-installed-application", "retry-locate-installed-application"]);
  }
});

test("rejects empty, relative and multiline container paths without resolving against the repository", async () => {
  for (const value of ["", "Joko.app", "./Joko.app", "../Joko.app", " /Users/runner/Joko.app", "/Users/runner/Joko.app\nother", "C:\\Joko.app"]) {
    assert.throws(() => requireSimulatorApplicationContainer(value), /absolute container path/u);
  }
  for (const replies of [["", ""], ["", "relative/Joko.app"], ["relative/Joko.app"]]) {
    const lookup = containerLookup([...replies]);
    await assert.rejects(locateInstalledSimulatorApplication(lookup.options), /absolute container path/u);
    assert.equal(lookup.calls.length, replies.length);
  }
});

test("keeps the previous killed-query recovery bounded to one read and rejects other command failures", async () => {
  const error = new Error("The host query failed.");
  const killed = { error, receipt: { result: "failed", exitCode: null, errorCode: null, signal: "SIGTERM", killed: true, elapsedMs: 30_001 } };
  const lookup = containerLookup([killed, "/Users/runner/Devices/owned/Joko.app"]);
  await locateInstalledSimulatorApplication(lookup.options);
  assert.equal(lookup.calls.length, 2);
  for (const changed of [{ signal: "SIGKILL" }, { exitCode: 1 }, { cancelled: true }, { elapsedMs: 29_999 }]) {
    const rejected = containerLookup([{ error, receipt: { ...killed.receipt, ...changed } }]);
    await assert.rejects(locateInstalledSimulatorApplication(rejected.options), error);
    assert.equal(rejected.calls.length, 1);
  }
});

test("recognizes the timed-out launch process read without admitting a different failure", () => {
  const step = "locate-launched-application-process";
  const timeoutMs = 30_000;
  const receipt = { step, timeoutMs, elapsedMs: 30_057, result: "failed", exitCode: null,
    errorCode: null, signal: "SIGTERM", killed: true, cancelled: false };
  assert.equal(isSimulatorStartupTimeout(receipt, step, timeoutMs), true);
  assert.equal(isSimulatorStartupTimeout(undefined, step, timeoutMs), false);
  for (const change of [{ step: "launch-owned-application" }, { timeoutMs: 180_000 }, { elapsedMs: 29_999 },
    { result: "passed" }, { exitCode: 1 }, { errorCode: "EACCES" }, { signal: "SIGKILL" }, { killed: false }, { cancelled: true }]) {
    assert.equal(isSimulatorStartupTimeout({ ...receipt, ...change }, step, timeoutMs), false);
  }
});

function simulatorProcessLookup(phase, responses) {
  const owner = { udid: "original-simulator", bundleId: "app.joko.mobile" };
  const calls = [], identities = [], observations = [];
  let receipt, current = true, retries = 0;
  const failure = new Error("Original process query failed.");
  const options = { owner, phase,
    command: async (binary, args, { timeout, startupLabel }) => {
      calls.push({ binary, args, timeout, startupLabel });
      const response = responses[calls.length - 1];
      assert.notEqual(response, undefined, "Unexpected additional process query");
      receipt = { step: startupLabel, timeoutMs: timeout, cancelled: false };
      if (typeof response === "string") {
        receipt.result = "passed";
        return response;
      }
      Object.assign(receipt, { result: "failed", elapsedMs: 30_049, killed: true, signal: "SIGTERM", exitCode: null, errorCode: null }, response);
      throw failure;
    },
    getReceipt: () => receipt,
    assertCurrent: () => { if (!current) throw new Error("The owned Simulator changed."); },
    verifyExecutable: async pid => { identities.push(pid); return true; },
    onRetry: async () => { retries += 1; },
    saveReceipt: () => observations.push(receipt.processLookup)
  };
  return { options, calls, identities, observations, failure, retries: () => retries, retire: () => { current = false; } };
}

const ownedProcessList = "PID Status Label\n1442 0 UIKitApplication:app.joko.mobile[origin]\n1660 0 UIKitApplication:app.joko.mobile.tests[sibling]";

test("retries a timed-out pre-UI process query once on the same owned Simulator", async () => {
  const lookup = simulatorProcessLookup("pre-ui-build", [{}, ownedProcessList]);
  assert.equal(await locateSimulatorApplicationProcess(lookup.options), 1442);
  assert.deepEqual(lookup.calls, Array.from({ length: 2 }, () => ({ binary: "xcrun",
    args: ["simctl", "spawn", "original-simulator", "launchctl", "list"], timeout: 30_000,
    startupLabel: "locate-pre-ui-build-application-process" })));
  assert.equal(lookup.retries(), 1);
  assert.deepEqual(lookup.identities, [1442]);
  assert.deepEqual(lookup.observations, [{ phase: "pre-ui-build", attempt: 2, category: "matched-ui-test-process",
    exactCandidateCount: 1, unique: true, safePid: true, installedExecutableMatches: true }]);
});

test("bounds the UI process retry and stops on an empty result, owner change or a different command failure", async () => {
  for (const [responses, attempts] of [[[{ exitCode: 1 }], 1], [[{}, {}], 2]]) {
    const lookup = simulatorProcessLookup("pre-ui-build", responses);
    await assert.rejects(locateSimulatorApplicationProcess(lookup.options), lookup.failure);
    assert.equal(lookup.calls.length, attempts);
    assert.deepEqual(lookup.identities, []);
  }
  const empty = simulatorProcessLookup("pre-ui-build", ["PID Status Label"]);
  await assert.rejects(locateSimulatorApplicationProcess(empty.options), /one exact application occurrence/u);
  assert.equal(empty.calls.length, 1);
  const retired = simulatorProcessLookup("pre-ui-build", [{}]);
  retired.options.onRetry = async () => { retired.retire(); };
  await assert.rejects(locateSimulatorApplicationProcess(retired.options), /owned Simulator changed/u);
  assert.equal(retired.calls.length, 1);
  const launch = simulatorProcessLookup("launch-timeout-recovery", ["PID Status Label", ownedProcessList]);
  assert.equal(await locateSimulatorApplicationProcess(launch.options), 1442);
  assert.equal(launch.retries(), 1);
});

test("rechecks for a late application process after verifying the installation before relaunch", async () => {
  const emptyTable = "PID Status Label\n1660 0 UIKitApplication:app.joko.mobile.tests[sibling]";
  const ambiguous = ownedProcessList + "\n1884 0 UIKitApplication:app.joko.mobile[other]";
  for (const [responses, expectedPid, expectedVerifications, expectedLaunches] of [
    [[emptyTable, emptyTable, emptyTable, emptyTable], 1661, 1, 1],
    [[emptyTable, emptyTable, ownedProcessList], 1442, 1, 0],
    [[emptyTable, emptyTable, ambiguous], undefined, 1, 0],
    [[ownedProcessList], 1442, 0, 0],
    [[{}, emptyTable], undefined, 0, 0],
    [[emptyTable, ambiguous], undefined, 0, 0]
  ]) {
    const lookup = simulatorProcessLookup("launch-timeout-recovery", responses);
    let verifications = 0, launches = 0;
    const recovery = recoverSimulatorApplicationLaunch({ locateProcess: () => locateSimulatorApplicationProcess(lookup.options),
      assertCurrent: lookup.options.assertCurrent,
      verifyBeforeRetry: async () => { assert.equal(lookup.calls.length, 2); verifications += 1; },
      launchAgain: async () => { launches += 1; return 1661; } });
    if (expectedPid === undefined) await assert.rejects(recovery, /one exact application occurrence/u);
    else assert.equal(await recovery, expectedPid);
    assert.equal(lookup.calls.length, responses.length);
    assert.equal(verifications, expectedVerifications);
    assert.equal(launches, expectedLaunches);
  }

  const lookup = simulatorProcessLookup("launch-timeout-recovery", [emptyTable, emptyTable]);
  const verificationFailure = new Error("The installed application changed.");
  await assert.rejects(recoverSimulatorApplicationLaunch({ locateProcess: () => locateSimulatorApplicationProcess(lookup.options),
    assertCurrent: lookup.options.assertCurrent, verifyBeforeRetry: async () => { throw verificationFailure; },
    launchAgain: async () => assert.fail("A failed installation check must end launch recovery.") }), verificationFailure);
  assert.equal(lookup.calls.length, 2);
});

test("leaves extra time only for the last read of the installed app before relaunch", async () => {
  const error = new Error("The host query timed out.");
  const killed = { error, receipt: { result: "failed", exitCode: null, errorCode: null, signal: "SIGTERM", killed: true, elapsedMs: 30_001 } };
  const container = "/Users/runner/Devices/owned/Joko.app";
  for (const [phase, label, retryTimeout] of [["after-install-timeout", "locate-application-after-install-timeout", 30_000],
    ["before-launch-retry", "locate-application-before-launch-retry", 90_000],
    ["pre-ui-build", "locate-pre-ui-build-application", 30_000],
    ["post-ui-build", "locate-post-ui-build-application", 30_000],
    ["post-ui-test", "locate-ui-tested-application", 30_000]]) {
    const lookup = containerLookup([killed, container]);
    assert.equal(await locateInstalledSimulatorApplication({ ...lookup.options, phase }), container);
    const args = ["simctl", "get_app_container", lookup.options.owner.simulatorUdid, lookup.options.owner.bundleId, "app"];
    assert.deepEqual(lookup.calls, [
      { binary: "xcrun", args, timeout: 30_000, startupLabel: label },
      { binary: "xcrun", args, timeout: retryTimeout, startupLabel: `retry-${label}` }
    ]);
    const unresponsive = containerLookup([killed, killed]);
    await assert.rejects(locateInstalledSimulatorApplication({ ...unresponsive.options, phase }), error);
    assert.equal(unresponsive.calls.length, 2);
  }
});

test("rejects a late UI container read after the original installed app or Metro retires", async () => {
  const lookup = containerLookup(["", "/Users/runner/Devices/owned/Joko.app"]);
  const command = lookup.options.command;
  lookup.options.command = async (...args) => {
    const result = await command(...args);
    if (lookup.calls.length === 2) lookup.retire();
    return result;
  };
  await assert.rejects(locateInstalledSimulatorApplication({ ...lookup.options, phase: "post-ui-build" }), /No owned Simulator/);
  assert.equal(lookup.calls.length, 2);
});

test("never repeats a query after owner replacement or cancellation", async () => {
  for (const retire of [lookup => lookup.retire(), lookup => lookup.controller.abort()]) {
    const lookup = containerLookup([""]);
    const command = lookup.options.command;
    lookup.options.command = async (...args) => { const result = await command(...args); retire(lookup); return result; };
    await assert.rejects(locateInstalledSimulatorApplication(lookup.options));
    assert.equal(lookup.calls.length, 1);
    assert.equal(lookup.retries, 0);
  }
});

test("retries only the pre-test accessibility runner failure with no application requests", () => {
  const failure = { targetName: "JokoCIUITests", testIdentifierString: "JokoCIUITests-Runner (25861) encountered an error",
    failureText: "The test runner failed to initialize for UI testing. (Underlying Error: Timed out waiting for AX loaded notification)" };
  const summary = { result: "Failed", totalTestCount: 1, passedTests: 0, failedTests: 1, skippedTests: 0, testFailures: [failure] };
  assert.equal(isUiRunnerAccessibilityStartupFailure(summary, 0, 0), true);
  for (const changed of [undefined, {}, { ...summary, passedTests: 1 }, { ...summary, skippedTests: 1 },
    { ...summary, testFailures: [failure, failure] }, { ...summary, testFailures: [{ ...failure, failureText: "Assertion failed" }] },
    { ...summary, testFailures: [{ ...failure, testIdentifierString: "JokoConnectionUITests/testConnectionPageInteractions" }] }]) {
    assert.equal(isUiRunnerAccessibilityStartupFailure(changed, 0, 0), false);
  }
  assert.equal(isUiRunnerAccessibilityStartupFailure(summary, 1, 0), false);
  assert.equal(isUiRunnerAccessibilityStartupFailure(summary, 0, 1), false);
});

test("rejects native initialization errors through the last GUI action without rejecting intended local transport errors", () => {
  assert.throws(() => assertNoNativeModuleError("ERROR [expo-notifications] Error reading persisted server registration info: private-value"),
    { message: "Native notification Keychain initialization failed; see metro.log." });
  assert.throws(() => assertNoNativeModuleError(
    " ERROR  [Invariant Violation: `new NativeEventEmitter()` requires a non-null argument.]"),
    { message: "Native event emitter initialized without a native module. See metro.log." });
  assert.doesNotThrow(() => assertNoNativeModuleError("CI local identity probe unavailable: 503"));
  assert.doesNotThrow(() => assertNoNativeModuleError("iOS Bundled apps/mobile/index.ts"));
});

test("aggregates numeric OS workload groups without retaining process identity or arbitrary text", () => {
  const result = summarizeProcesses(" 31.5 2048 U /System/Library/mdworker_shared\n"
    + " 10.1 1024 R+ /Library/Developer/CoreSimulator/Volumes/private-name/installd\n"
    + " 0.2 512 S /private-credential-value/private-process\n"
    + " -1 100 R invalid\n 0 9007199254740992 R invalid\n");
  assert.deepEqual(result.total, { count: 3, cpuPercent: 41.8, rssKiB: 3584, running: 1, uninterruptible: 1 });
  assert.equal(result.groups.spotlight.uninterruptible, 1);
  assert.equal(result.groups.installer.running, 1);
  assert.equal(result.groups.other.count, 1);
  assert.doesNotMatch(JSON.stringify(result), /private|Library|installd|mdworker/u);
  assert.throws(() => summarizeProcesses("not a process observation"));
});

test("projects page size and selected VM counters without preserving unknown fields", () => {
  const result = parseVirtualMemory("Mach Virtual Memory Statistics: (page size of 16384 bytes)\n"
    + "Pages free: 123.\nPages occupied by compressor: 456.\nSwapouts: 789.\n"
    + "private-credential-value: 42.\nPages active: invalid\n");
  assert.deepEqual(result, { pageSizeBytes: 16384, counters: { free: 123, compressor: 456, swapouts: 789 } });
  assert.throws(() => parseVirtualMemory("unknown output"));
});

const simulatorUdid = "12345678-1234-1234-1234-123456789ABC";
const suffix = `/${simulatorUdid}/data/Containers/Bundle/Application/current/Joko.app/Joko`;
const owner = { simulatorUdid, bundleId: "app.joko.mobile", installedExecutable: `/Users/runner/Devices${suffix}` };
const report = () => ({ pid: 412, procPath: owner.installedExecutable,
  bundleInfo: { CFBundleIdentifier: owner.bundleId }, exception: { type: "EXC_CRASH", signal: "SIGKILL" },
  termination: { namespace: "SPRINGBOARD", code: 0x8badf00d } });

test("reads the current two-object IPS shape and projects an owned watchdog termination", () => {
  const decoded = parseCrashReport(JSON.stringify({ bug_type: "309" }) + "\n" + JSON.stringify(report(), null, 2));
  const result = projectOwnedCrash(decoded, owner);
  assert.equal(result?.termination.code, 0x8badf00d);
  assert.equal(result?.termination.namespace, "SPRINGBOARD");
  assert.equal(result?.exception.signal, "SIGKILL");
});

test("requires the exact device and installed occurrence even when the home prefix is redacted", () => {
  assert.equal(projectOwnedCrash({ ...report(), procPath: `/Users/USER/*${suffix}` }, owner)?.pid, 412);
  assert.equal(projectOwnedCrash({ ...report(), procPath: owner.installedExecutable.replace("/current/", "/previous/") }, owner), undefined);
  assert.equal(projectOwnedCrash(report(), { ...owner, simulatorUdid: "87654321-1234-1234-1234-123456789ABC" }), undefined);
  assert.equal(projectOwnedCrash({ ...report(), procPath: "/Users/USER/*/Joko.app/Joko" }, owner), undefined);
});

test("rejects other applications and reports without an installed executable", () => {
  assert.equal(projectOwnedCrash({ ...report(), bundleInfo: { CFBundleIdentifier: "other.application" } }, owner), undefined);
  assert.equal(projectOwnedCrash(report(), { ...owner, installedExecutable: undefined }), undefined);
  assert.equal(projectOwnedCrash({ ...report(), pid: -1 }, owner), undefined);
});

test("never projects arbitrary strings, paths, arguments, credentials or report contents", () => {
  const privateValue = "private-credential-value";
  const input = { ...report(), procArgs: [privateValue], threads: [{ text: privateValue }],
    exception: { type: privateValue, signal: privateValue, reason: privateValue },
    termination: { namespace: privateValue, code: privateValue, indicator: privateValue } };
  const projected = projectOwnedCrash(input, owner);
  assert.deepEqual(projected, { pid: 412, exception: { type: null, signal: null }, termination: { namespace: null, code: null } });
  assert.equal(JSON.stringify(projected).includes(privateValue), false);
  assert.equal(JSON.stringify(projected).includes("/Users/"), false);
});

test("projects only fixed WebKit startup counters for the exact pre-input process and time window", () => {
  const startedAt = Date.parse("2026-10-24T21:12:00Z"), finishedAt = startedAt + 180_000;
  const startupOwner = { ...owner, startup: { pid: 412, startedAt, finishedAt } };
  const record = { processID: 412, processImagePath: owner.installedExecutable, timestamp: "2026-10-24 21:12:05.123456+0000",
    subsystem: "com.apple.WebKit", eventMessage: "WebProcessProxy::didFinishLaunching: Invalid connection identifier private-credential-value" };
  const result = projectOwnedStartupLogs([record,
    { ...record, processID: 413 },
    { ...record, processImagePath: owner.installedExecutable.replace("/current/", "/previous/") },
    { ...record, timestamp: "2026-10-24T21:11:59Z" },
    { ...record, timestamp: "2026-10-24T21:15:01Z" },
    { ...record, timestamp: "private-credential-value" },
    { ...record, subsystem: "unrelated.application" },
    { ...record, eventMessage: "WebProcessProxy::didBecomeUnresponsive: https://private.example/token" }
  ], startupOwner);
  assert.deepEqual(result, { examinedRecords: 8, ownedRecords: 3, webKitRecords: 2,
    events: { launchMessages: 1, launchFailures: 1, processTerminations: 0, unresponsive: 1,
      provisionalLoadFailures: 0, loadFailures: 0, finishedLoads: 0 } });
  assert.doesNotMatch(JSON.stringify(result), /private|token|https|Users|Joko/u);
  for (const changed of [{ ...startupOwner, startup: undefined }, { ...startupOwner, installedExecutable: undefined },
    { ...startupOwner, simulatorUdid: "other-device" }, { ...startupOwner, startup: { pid: -1, startedAt, finishedAt } }]) {
    assert.throws(() => projectOwnedStartupLogs([record], changed));
  }
});
