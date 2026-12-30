#!/usr/bin/env node

import { spawn, spawnSync } from "node:child_process";
import { randomBytes, X509Certificate } from "node:crypto";
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { cwd: root, stdio: "inherit", ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} failed with exit code ${String(result.status)}.`);
  return result.stdout;
}

function capture(command, args, options = {}) {
  return run(command, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...options }).trim();
}

function summary(value) {
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${value}\n`);
}

function buildTerminalReader(temporary, environment) {
  const sdk = environment.ANDROID_HOME || environment.ANDROID_SDK_ROOT;
  const tools = join(sdk, "build-tools", "36.0.0");
  const platform = join(sdk, "platforms", "android-36", "android.jar");
  const source = join(root, "scripts", "ci", "android-terminal-reader");
  const classes = join(temporary, "reader");
  const unsigned = join(temporary, "reader-unsigned.apk");
  const signed = join(temporary, "reader.apk");
  mkdirSync(classes);
  const jdk = join(environment.JAVA_HOME, "bin");
  const readerJar = join(temporary, "reader.jar");
  run(join(jdk, "javac"), ["--release", "11", "-classpath", platform, "-d", classes,
    join(source, "TerminalReader.java"), join(source, "QrReceiver.java"), join(source, "DiagramPinch.java"),
    join(source, "DiagramSurface.java"), join(source, "MobileWindow.java")]);
  // Include javac's nested classes in D8, keeping the host-only test outside the archive.
  run(join(jdk, "jar"), ["--create", "--file", readerJar, "-C", classes, "."]);
  run(join(jdk, "javac"), ["--release", "11", "-classpath", readerJar, "-d", classes, join(source, "DiagramSurfaceTest.java")]);
  run(join(jdk, "java"), ["-cp", classes, "app.joko.test.terminalreader.DiagramSurfaceTest"]);
  run(join(tools, "d8"), ["--lib", platform, "--min-api", "34", "--output", classes, readerJar]);
  run(join(tools, "aapt2"), ["link", "-I", platform, "--manifest", join(source, "AndroidManifest.xml"), "-o", unsigned]);
  run("zip", ["-q", "-j", unsigned, join(classes, "classes.dex")]);
  run(join(tools, "apksigner"), ["sign", "--ks", environment.JOKO_ANDROID_KEYSTORE_PATH,
    "--ks-key-alias", environment.JOKO_ANDROID_KEY_ALIAS, "--ks-pass", "env:JOKO_ANDROID_KEYSTORE_PASSWORD",
    "--key-pass", "env:JOKO_ANDROID_KEY_PASSWORD", "--out", signed, unsigned], { env: environment });
  run(join(tools, "apksigner"), ["verify", signed]);
  return signed;
}

function build() {
  const sourceStatus = run("git", ["-c", "core.quotePath=true", "status", "--porcelain=v1"], {
    encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 10_000, maxBuffer: 256 * 1024
  });
  if (sourceStatus.trim()) {
    // Report only bounded, quoted status paths. Dependency preparation never
    // exempts tracked lockfiles or other source changes from the clean gate.
    const entries = sourceStatus.trimEnd().split(/\r?\n/u);
    process.stderr.write(`[android-source-status] ${JSON.stringify({
      totalEntries: entries.length,
      entries: entries.slice(0, 40).map((entry) => entry.slice(0, 1024)),
      truncated: entries.length > 40 || entries.some((entry) => entry.length > 1024)
    })}\n`);
    const lockDiff = spawnSync("git", ["--no-pager", "diff", "--no-color", "--no-ext-diff", "--no-textconv", "--unified=2", "HEAD", "--", "pnpm-lock.yaml"], {
      cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 10_000, maxBuffer: 1024 * 1024
    });
    if (lockDiff.error || lockDiff.status !== 0) {
      process.stderr.write(`[android-lockfile-diff] ${JSON.stringify({ available: false, reason: lockDiff.error?.code === "ENOBUFS" ? "diff_limit" : "git_unavailable" })}\n`);
    } else {
      const lines = lockDiff.stdout.trimEnd().split(/\r?\n/u).filter((line, index, all) => line || all.length > 1);
      const safe = line => line
        .replace(/(:\/\/)[^/\s]*@/gu, "$1[redacted]@")
        .replace(/(https?:\/\/[^\s'"?#]*)(?:[?#][^\s'"]*)/gu, "$1?[redacted]")
        .replace(/((?:_authToken|_auth|authorization|password|secret|access_token|refresh_token|api_key|token)\s*:\s*).*/giu, "$1[redacted]");
      const output = []; let characters = 0, truncated = lines.length > 160;
      for (const line of lines.slice(0, 160)) {
        const redacted = safe(line), bounded = redacted.slice(0, 1024);
        if (characters + bounded.length > 32 * 1024) { truncated = true; break; }
        if (redacted.length !== bounded.length) truncated = true;
        output.push(bounded); characters += bounded.length;
      }
      process.stderr.write(`[android-lockfile-diff] ${JSON.stringify({ available: true, totalLines: lines.length, lines: output, truncated })}\n`);
    }
    throw new Error("The CI APK requires a clean source checkout.");
  }
  const temporary = mkdtempSync(join(resolve(process.env.RUNNER_TEMP), "joko-android-ci-"));
  const signerDirectory = join(temporary, "private-signer");
  mkdirSync(signerDirectory, { mode: 0o700 });
  const keystore = join(signerDirectory, "ci-test-signing.p12");
  const password = randomBytes(32).toString("hex");
  process.stdout.write(`::add-mask::${password}\n`);
  const environment = {
    ...process.env,
    JOKO_ANDROID_KEYSTORE_PATH: keystore,
    JOKO_ANDROID_KEYSTORE_PASSWORD: password,
    JOKO_ANDROID_KEY_ALIAS: "joko-ci-test",
    JOKO_ANDROID_KEY_PASSWORD: password,
    // The existing builder retains assembleRelease. Gradle's project-property
    // environment override selects only the actual CI emulator architecture.
    ORG_GRADLE_PROJECT_reactNativeArchitectures: "x86_64",
    // Configure the daemon, not just the lightweight Gradle launcher. Release
    // lint exhausted the template's 512 MiB metaspace and then failed to stop.
    GRADLE_OPTS: `${process.env.GRADLE_OPTS ?? ""} -Dorg.gradle.daemon=false -Dorg.gradle.workers.max=2 -Dorg.gradle.jvmargs="-Xmx2048m -XX:MaxMetaspaceSize=1024m -XX:+ExitOnOutOfMemoryError"`
  };
  const keytool = join(process.env.JAVA_HOME, "bin", "keytool");
  const output = join(temporary, "artifacts");
  // A separate, parent-bound reader can observe the live build while the
  // official builder owns its synchronous Gradle child. It never stops it.
  const observer = spawn(process.execPath, [fileURLToPath(new URL("./android-build-observer.mjs", import.meta.url))], {
    cwd: root, stdio: ["pipe", "inherit", "inherit"], windowsHide: true,
    env: { JAVA_HOME: process.env.JAVA_HOME ?? "" }
  });
  observer.on("error", () => process.stderr.write('[android-native-build-observation] {"available":false}\n'));
  observer.stdin.on("error", () => {});
  try {
    capture(keytool, ["-genkeypair", "-noprompt", "-storetype", "PKCS12", "-keystore", keystore,
      "-alias", environment.JOKO_ANDROID_KEY_ALIAS, "-storepass:env", "JOKO_ANDROID_KEYSTORE_PASSWORD",
      "-keypass:env", "JOKO_ANDROID_KEY_PASSWORD", "-keyalg", "RSA", "-keysize", "2048", "-validity", "2",
      "-dname", "CN=Joko CI Test, OU=Ephemeral Actions build, O=Joko"], { env: environment });
    chmodSync(keystore, 0o600);
    const pem = capture(keytool, ["-exportcert", "-rfc", "-keystore", keystore,
      "-alias", environment.JOKO_ANDROID_KEY_ALIAS, "-storepass:env", "JOKO_ANDROID_KEYSTORE_PASSWORD"], { env: environment });
    const certificate = new X509Certificate(pem).fingerprint256.replaceAll(":", "").toLowerCase();
    environment.JOKO_ANDROID_SIGNING_CERT_SHA256 = certificate;
    run(process.execPath, ["apps/mobile/scripts/build-android-artifacts.mjs", "--execute", "--artifacts", "apk",
      "--skip-git-gate", "--out", output], { env: environment });
    // Configure the generated project while its original ephemeral CI signing
    // material is still in scope; a later standalone Gradle pass must not try
    // to read the removed signer or introduce a second signing authority.
    run("./gradlew", [":joko-plugin-oauth:testReleaseUnitTest", ":joko-mobile-partner-audio:testReleaseUnitTest",
      ":joko-shortcuts:testReleaseUnitTest", ":joko-mobile-mcp-app-surface:testReleaseUnitTest",
      "--no-daemon", "--max-workers=2"], {
      cwd: join(root, "apps/mobile/android"), env: environment
    });

    const manifest = JSON.parse(readFileSync(join(output, "joko-mobile-artifact.json"), "utf8"));
    const artifact = manifest.artifacts?.find((entry) => entry.kind === "apk");
    if (manifest.platform !== "android" || manifest.source?.tree !== "clean"
      || manifest.source?.productionGate !== "bypassed" || manifest.source?.commit !== capture("git", ["rev-parse", "HEAD"])
      || manifest.application?.package !== "app.joko.mobile" || manifest.artifacts?.length !== 1
      || artifact?.signingCertificateSha256 !== certificate) {
      throw new Error("The official builder did not produce the expected clean, CI-test-signed Android artifact identity.");
    }
    const apk = join(output, artifact.fileName);
    const architectures = [...new Set(capture("unzip", ["-Z1", apk]).split(/\r?\n/u)
      .map((entry) => /^lib\/([^/]+)\/[^/]+\.so$/u.exec(entry)?.[1]).filter(Boolean))];
    if (architectures.length !== 1 || architectures[0] !== "x86_64") {
      throw new Error(`The actual CI APK has unexpected native architectures: ${architectures.join(", ")}.`);
    }
    writeFileSync(join(output, "android-ci-native-architectures.json"), `${JSON.stringify(architectures)}\n`);
    const reader = buildTerminalReader(temporary, environment);
    appendFileSync(process.env.GITHUB_OUTPUT, `artifact-directory=${output}\napk-path=${apk}\nreader-path=${reader}\n`);
    summary(`Android APK: x86_64 assembleRelease using an ephemeral CI test certificate (${certificate}). `
      + `The official builder verified its package, version, runtime fingerprint and signature, and emitted the original manifest `
      + `with source.productionGate=bypassed at ${manifest.source.commit}. This is a non-release test artifact; `
      + `the private test key is deleted and is never uploaded.`);
  } catch (error) {
    observer.stdin.end("failed");
    throw error;
  } finally {
    if (!observer.stdin.writableEnded) observer.stdin.end();
    rmSync(signerDirectory, { recursive: true, force: true });
  }
}

function test() {
  const serial = process.env.ANDROID_SERIAL;
  const avd = process.env.JOKO_ANDROID_TEST_AVD;
  const apk = process.env.JOKO_ANDROID_TEST_APK;
  const reader = process.env.JOKO_ANDROID_TERMINAL_READER;
  const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT;
  if (!serial || !/^emulator-\d+$/u.test(serial) || !avd?.startsWith("joko-")
    || !apk || !isAbsolute(apk) || !reader || !isAbsolute(reader) || !sdk || !isAbsolute(sdk)) {
    throw new Error("CI requires an explicit isolated Joko emulator and absolute SDK/APK paths.");
  }
  const adb = join(sdk, "platform-tools", "adb");
  const adbTimeout = { timeout: 30_000 };
  if (capture(adb, ["-s", serial, "emu", "avd", "name"], adbTimeout).split(/\r?\n/u)[0] !== avd
    || capture(adb, ["-s", serial, "shell", "getprop", "ro.kernel.qemu"], adbTimeout) !== "1") {
    throw new Error("The Android CI target is not the owned Joko AVD.");
  }
  // The fresh emulator uses an unavailable loopback DNS server. Keep Private DNS
  // disabled too: the configured example update authority stays offline, while
  // the test's numeric loopback address and ADB reverse remain usable.
  run(adb, ["-s", serial, "shell", "settings", "put", "global", "private_dns_mode", "off"], adbTimeout);
  const directory = dirname(apk);
  const report = join(directory, "android-native-gui-result.json");
  const browser = process.env.JOKO_BROWSER_EXECUTABLE;
  if (!browser || !isAbsolute(browser)) throw new Error("Missing the approved sandboxed browser for the installed screen plugin.");
  const environment = { ...process.env, JOKO_ANDROID_TEST_SERIAL: serial, JOKO_ANDROID_ADB: adb, JOKO_BROWSER_EXECUTABLE: browser };
  let passed = false;
  try {
    run("pnpm", ["--filter", "@joko/e2e", "exec", "vitest", "run", "--config", "vitest.config.ts",
      "src/mobile-packaged-android.e2e.test.ts", "--reporter=default", "--reporter=json", `--outputFile.json=${report}`],
    { env: environment });
    const result = JSON.parse(readFileSync(report, "utf8"));
    if (result.numTotalTests !== 1 || result.numPassedTests !== 1 || result.numPendingTests !== 0) {
      throw new Error("The native Android GUI test must run and pass once; skipped tests are not CI evidence.");
    }
    passed = true;
  } finally {
    const logs = spawnSync(adb, ["-s", serial, "logcat", "-d", "-t", "2000"],
      { encoding: "utf8", maxBuffer: 8 * 1024 * 1024, timeout: 10_000 });
    writeFileSync(join(directory, "android-logcat.txt"), logs.stdout ?? logs.stderr ?? "No logcat output was available.\n");
    const diagnosticReceipts = [];
    for (const [file, args] of [
      ["android-crash-logcat.txt", ["-b", "crash", "-d", "--max-count=200", "-v", "threadtime"]],
      ["android-runtime-errors.txt", ["-b", "main", "-d", "--max-count=400", "-v", "threadtime",
        "ReactNativeJS:E", "ReactNative:E", "AndroidRuntime:E", "libc:F", "*:S"]]
    ]) {
      // Read the dedicated crash buffer and tag-filtered retained main buffer,
      // rather than letting repeated UI hierarchy dumps consume the log tail.
      const result = spawnSync(adb, ["-s", serial, "logcat", ...args], {
        encoding: "utf8", maxBuffer: 2 * 1024 * 1024, timeout: 10_000
      });
      const stdout = Buffer.from(result.stdout ?? "");
      const bytes = stdout.subarray(0, 2 * 1024 * 1024);
      writeFileSync(join(directory, file), bytes);
      diagnosticReceipts.push({ file, exitCode: result.status, signal: result.signal, error: !!result.error,
        stdoutBytes: stdout.length, stderrBytes: Buffer.byteLength(result.stderr ?? ""), savedBytes: bytes.length,
        clipped: stdout.length > bytes.length });
    }
    writeFileSync(join(directory, "android-diagnostic-logs.json"), `${JSON.stringify({ captures: diagnosticReceipts }, null, 2)}\n`);
    summary(`Android native GUI ${passed ? "passed" : "did not complete successfully"} on ${avd} (${serial}). `
      + `The existing packaged E2E verifies installed APK bytes, real native pairing, rich input, canonical image/file resources, `
      + `force-stop/reopen and no duplicate dispatch against a local instrumented Orchestrator fixture. `
      + `The example update authority is offline under isolated DNS. This does not verify a physical device, provider/account service, `
      + `APK self-update installation, OTA delivery, or a production signing identity.`);
  }
}

try {
  if (process.platform !== "linux" || process.env.GITHUB_ACTIONS !== "true"
    || !process.env.RUNNER_TEMP || !process.env.GITHUB_STEP_SUMMARY) {
    throw new Error("This helper only runs inside the Linux GitHub Actions Mobile job.");
  }
  if (process.argv[2] === "build" && process.env.GITHUB_OUTPUT && process.env.JAVA_HOME) build();
  else if (process.argv[2] === "test") test();
  else throw new Error("Expected build (with JAVA_HOME/GITHUB_OUTPUT) or test.");
} catch (error) {
  process.stderr.write(`Android native CI failed: ${error instanceof Error ? error.message : "unknown error"}\n`);
  process.exitCode = 1;
}
