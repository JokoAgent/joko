/// <reference types="node" />

import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";

interface DesktopManifest {
  readonly dependencies?: Readonly<Record<string, string>>;
  readonly devDependencies?: Readonly<Record<string, string>>;
  readonly scripts?: Readonly<Record<string, string>>;
}

interface DesktopTsConfig {
  readonly include?: readonly string[];
  readonly compilerOptions?: {
    readonly outDir?: string;
    readonly tsBuildInfoFile?: string;
  };
}

interface BuilderFileSet {
  readonly from: string;
  readonly to: string;
  readonly filter?: readonly string[];
}

interface BuilderConfig {
  readonly asar: boolean;
  readonly electronVersion: string;
  readonly publish: unknown;
  readonly directories: { readonly output: string; readonly buildResources: string };
  readonly files: readonly string[];
  readonly extraResources: readonly BuilderFileSet[];
  readonly afterPack: string;
  readonly afterSign: string;
  readonly nsis: { readonly oneClick: boolean; readonly perMachine: boolean; readonly selectPerMachineByDefault: boolean;
    readonly allowElevation: boolean; readonly allowToChangeInstallationDirectory: boolean; readonly include: string };
  readonly win: { readonly icon: string; readonly forceCodeSigning: boolean; readonly target: readonly string[] };
  readonly mac: { readonly icon: string; readonly identity: unknown; readonly target: readonly string[] };
  readonly linux: { readonly icon: string; readonly target: readonly string[] };
}

const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as DesktopManifest;
const tsconfig = JSON.parse(readFileSync(new URL("../tsconfig.json", import.meta.url), "utf8")) as DesktopTsConfig;
const config = JSON.parse(readFileSync(new URL("../electron-builder.json", import.meta.url), "utf8")) as BuilderConfig;
const nativeArtifacts = createRequire(import.meta.url)("../scripts/native-helper-artifacts.cjs") as {
  SIMPLE_NATIVE_ARTIFACTS: Record<string, { directory: string; helpers: Record<string, string> }>;
  REMOTE_NATIVE_DIGEST_ARTIFACTS: Record<string, readonly { name: string }[]>;
};
const workspace = readFileSync(new URL("../../../pnpm-workspace.yaml", import.meta.url), "utf8");
const packagedAudit = readFileSync(new URL("../scripts/audit-packaged.cjs", import.meta.url), "utf8");
const nativeGamepadBuild = readFileSync(new URL("../scripts/build-native-gamepad.mjs", import.meta.url), "utf8");
const nativeRemoteDesktopBuild = readFileSync(
  new URL("../scripts/build-native-remote-desktop.mjs", import.meta.url), "utf8"
);
const nativeGamepadSwift = readFileSync(new URL("../native/gamepad/macos-gamepad-helper.swift", import.meta.url), "utf8");
const nativeGamepadSwitch2 = readFileSync(new URL("../native/gamepad/switch2_usb.c", import.meta.url), "utf8");
const packagedSmoke = readFileSync(new URL("../scripts/smoke-packaged.mjs", import.meta.url), "utf8");
const packagedSmokeHelpers = readFileSync(new URL("../scripts/smoke-packaged-helpers.mjs", import.meta.url), "utf8");
const desktopMain = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
const runtimeProcessMonitorPreload = readFileSync(
  new URL("../src/runtime-process-monitor-preload.cts", import.meta.url),
  "utf8"
);

describe("Desktop distribution", () => {
  it("invalidates incremental state whenever compiled Desktop output is removed", () => {
    expect(tsconfig.compilerOptions).toMatchObject({
      outDir: "dist",
      tsBuildInfoFile: "dist/tsconfig.tsbuildinfo"
    });
    expect(manifest.scripts?.["build:runtime-stager"]).toBe("tsc -b tsconfig.json --force && node scripts/inline-preload-contract.cjs");
  });

  it("pins an inert builder toolchain and keeps build-only packages out of production dependencies", () => {
    expect(manifest.dependencies).toEqual({
      "@jokoagent/linkspan-core": "*",
      "@jokoagent/linkspan-http-connect": "*",
      "@jokoagent/linkspan-iroh": "*",
      "@jokoagent/linkspan-tailcat": "*",
      "@jokoagent/linkspan-iroh-node": "*",
      "@jokoagent/linkspan-tailcat-node": "*",
      "@jokoagent/linkspan-webrtc": "*",
      "@jokoagent/linkspan-webrtc-node": "*",
      "@bufbuild/protobuf": "2.14.0",
      "@connectrpc/connect": "2.1.2",
      "@connectrpc/connect-node": "2.1.2",
      "@joko/connection-transport": "workspace:*",
      "@joko/contracts": "workspace:*",
      "@joko/device-peer": "workspace:*",
      "@joko/remote-desktop-sync": "workspace:*",
      "@joko/voice-input": "workspace:*",
      "@joko/voice-speaker": "workspace:*",
      "electron-updater": "6.8.9",
      "electron-window-state": "5.0.3",
      loudness: "0.4.2",
      sharp: "0.35.3",
      "sherpa-onnx-node": "1.13.8",
      "smol-toml": "1.6.1",
      tar: "7.5.24",
      yaml: "2.9.0"
    });
    expect(manifest.devDependencies).toMatchObject({
      "@joko/web": "workspace:*",
      electron: "43.6.0",
      "electron-builder": "26.15.3"
    });
    expect(manifest.scripts?.["package:dir"]).toContain("--dir --publish never");
    expect(manifest.scripts?.["package:artifacts"]).toContain("--publish never");
    expect(config.electronVersion).toBe("43.6.0");
    expect(config.publish).toBeNull();
    expect(workspace).toContain("electron-winstaller: false");
    expect(workspace).not.toContain("electron-winstaller: true");
  });

  it("packages only compiled host/web inputs and an external sanitized Orchestrator runtime", () => {
    expect(config.asar).toBe(false);
    expect(config.files).toEqual(expect.arrayContaining([
      "dist/**/*.js",
      "dist/**/*.cjs",
      "dist/web/**/*",
      "!dist/orchestrator-runtime/**",
      expect.stringContaining("map,ts,tsx,cts,mts,proto,tsbuildinfo,c,cc,cpp"),
      "!**/{test,tests,__tests__,coverage,fixtures,workspace}/**",
      "!**/*.test.*",
      "!**/WORKSPACE",
      "!**/WORKSPACE/**",
      "!**/{.env,.env.*,*.db,*.db-shm,*.db-wal,*.log}"
    ]));
    expect(config.extraResources.filter(item => !item.to.startsWith("app/node_modules/@jokoagent/" )).map(({ from, to }) => ({ from, to }))).toEqual([
      { from: "resources/app-update.yml", to: "app-update.yml" },
      { from: "resources/native-task-status-sounds", to: "native-task-status-sounds" },
      { from: "dist/native-voice-shortcut", to: "native-voice-shortcut" },
      { from: "dist/native-system-frontmost-input", to: "native-system-frontmost-input" },
      { from: "dist/native-hardware", to: "native-hardware" },
      { from: "dist/native-gamepad", to: "native-gamepad" },
      { from: "dist/native-menu-bar", to: "native-menu-bar" },
      { from: "dist/native-remote-desktop", to: "native-remote-desktop" },
      { from: "dist/orchestrator-runtime", to: "orchestrator-runtime" },
      { from: "dist/orchestrator-runtime/node_modules", to: "orchestrator-runtime/node_modules" }
    ]);
    expect(config.extraResources.find(item => item.to === "native-gamepad")?.filter).toEqual([
      "manifest.json", "joko-macos-gamepad-helper", "joko-windows-gamepad-helper.exe", "joko-linux-gamepad-helper"
    ]);
    expect(config.extraResources.find(item => item.to === "native-remote-desktop")?.filter).toEqual([
      "manifest.json", "joko-macos-remote-desktop-capture", "joko-macos-remote-desktop-input",
      "joko-macos-remote-credentials", "JokoRemoteCredentials_JokoRemoteCredentials.bundle/**/*",
      "joko-windows-remote-desktop-input.exe",
      "joko-windows-remote-desktop-host.exe", "joko-windows-remote-desktop-host.node",
      "joko-linux-remote-desktop-input", "joko-linux-remote-desktop-capture", "joko-linux-remote-desktop-clipboard",
      "linux-viewer-display.py", "linux-credentials/main.py", "linux-credentials/channel.py", "linux-credentials/host.py",
      "linux-credentials/storage.py", "linux-credentials/platform_linux.py", "linux-credentials/requirements.txt",
      "joko-hyprland-privacy.so", "joko-hyprland-privacy.json"
    ]);
    expect(config.extraResources.filter(item => item.to.startsWith("orchestrator-runtime")))
      .toEqual(expect.arrayContaining([
        expect.objectContaining({ from: "dist/orchestrator-runtime", filter: expect.arrayContaining([
          "!node_modules/**", "!**/*.test.*",
          "!dist/linkspan-helper/**", "!dist/linkspan-runtime/**",
          expect.stringContaining("map,ts,tsx,cts,mts,proto,tsbuildinfo,c,cc,cpp")
        ]) }),
        expect.objectContaining({ from: "dist/orchestrator-runtime/node_modules",
          filter: expect.arrayContaining(["!**/*.test.*", "!**/WORKSPACE", "!**/WORKSPACE/**",
            "!**/{.env,.env.*,*.db,*.db-shm,*.db-wal,*.log}"]) })
      ]));
    expect(config.afterPack).toBe("scripts/audit-packaged.cjs");
    expect(packagedAudit).toContain("await copyPreparedLinkspanRuntimes(context.packager.projectDir, resourcesRoot)");
    expect(config.afterSign).toBe("scripts/seal-windows-native-remote-desktop.cjs");
  });

  it("builds and packages the fixed native gamepad targets on all three supported desktop platforms", () => {
    expect(manifest.scripts?.["build:native-gamepad"]).toBe("node scripts/build-native-gamepad.mjs");
    expect(manifest.scripts?.build).toContain("pnpm build:native-gamepad");
    expect(manifest.scripts?.["package:dir"]).toContain("node scripts/build-native-gamepad.mjs");
    expect(manifest.scripts?.["package:artifacts"]).toContain("node scripts/build-native-gamepad.mjs");
    expect(config.extraResources.find(item => item.to === nativeArtifacts.SIMPLE_NATIVE_ARTIFACTS["gamepad"]?.directory)?.filter)
      .toEqual(expect.arrayContaining(Object.values(nativeArtifacts.SIMPLE_NATIVE_ARTIFACTS["gamepad"]?.helpers ?? {})));
    expect(nativeGamepadBuild).toContain('x64: { compilerArchitecture: "x86_64", triple: "x86_64-apple-macos11.0" }');
    expect(nativeGamepadBuild).toContain('arm64: { compilerArchitecture: "arm64", triple: "arm64-apple-macos11.0" }');
    expect(nativeGamepadBuild).toContain('"GameController"');
    expect(nativeGamepadBuild).toContain('"IOKit"');
    expect(nativeGamepadBuild).toContain("assertMachOArchitecture(bytes, architecture)");
    expect(nativeGamepadBuild).toContain("export function buildNativeGamepad(");
    expect(packagedAudit).toContain("buildNativeGamepad({");
    expect(packagedAudit).toContain("architecture: targetArch");
    expect(packagedAudit).toContain('output: resolve(resourcesRoot, "native-gamepad")');
    expect(nativeGamepadSwift).toContain("GCController.shouldMonitorBackgroundEvents = true");
    expect(nativeGamepadSwift).toContain('trimmed == "switch2-usb on"');
    expect(nativeGamepadSwitch2).toContain("#define NINTENDO_VID 0x057E");
    expect(nativeGamepadSwitch2).toContain("#define SWITCH2_PRO_PID 0x2069");
    expect(nativeGamepadSwitch2).toContain("#define SWITCH2_IFACE 1");
    expect(nativeGamepadSwitch2).toContain("static atomic_bool g_stop = ATOMIC_VAR_INIT(false)");
    expect(nativeGamepadSwitch2).toContain("atomic_load_explicit(&g_stop, memory_order_acquire)");
    expect(nativeGamepadSwitch2).toContain("atomic_store_explicit(&g_stop, true, memory_order_release)");

    const replacement = nativeGamepadSwift.slice(
      nativeGamepadSwift.indexOf("if observed[family] !== controller"),
      nativeGamepadSwift.indexOf("emitPresence(from: controller, family: family)")
    );
    expect(replacement).toContain("previous.extendedGamepad?.valueChangedHandler = nil");
    expect(replacement).toContain('lastPresenceSignature[family] = "absent"');
    expect(replacement).toContain('emit(["kind": "presence", "present": false, "family": family])');
    expect(replacement.indexOf('"present": false')).toBeLessThan(replacement.indexOf("observed[family] = controller"));
    expect(replacement.indexOf("observed[family] = controller")).toBeLessThan(replacement.indexOf("attach(controller)"));
    expect(replacement).toContain('else if family == "nintendo" && nintendoUsesSwitch2Usb');

    const missingController = nativeGamepadSwift.slice(
      nativeGamepadSwift.indexOf("guard let controller = next[family] else"),
      nativeGamepadSwift.indexOf("if observed[family] !== controller")
    );
    expect(missingController).toContain("let previous = observed[family]");
    expect(missingController).toContain("previous?.extendedGamepad?.valueChangedHandler = nil");
    expect(missingController.indexOf("previous?.extendedGamepad?.valueChangedHandler = nil"))
      .toBeLessThan(missingController.indexOf('if family == "nintendo"'));
    expect(missingController).toContain("if previous != nil || lastPresenceSignature[family] != \"absent\"");
    expect(missingController.indexOf('"present": false'))
      .toBeLessThan(missingController.indexOf("if switch2UsbWanted"));

    const switch2Emission = nativeGamepadSwift.slice(
      nativeGamepadSwift.indexOf("private func emitSwitch2("),
      nativeGamepadSwift.indexOf("private func attach(")
    );
    expect(switch2Emission).toContain("if !nintendoUsesSwitch2Usb,");
    expect(switch2Emission.indexOf('"present": false'))
      .toBeLessThan(switch2Emission.indexOf("nintendoUsesSwitch2Usb = true"));

    const packagedGamepadAudit = packagedAudit.slice(
      packagedAudit.indexOf("async function auditNativeMacHelper("),
      packagedAudit.indexOf("async function prepareNativeRemoteDesktopForPackage(")
    );
    expect(packagedGamepadAudit.indexOf("info.size < 32"))
      .toBeLessThan(packagedGamepadAudit.indexOf("const bytes = await readFile(path)"));
  });

  it("builds and audits only the fixed Remote Desktop native helpers", () => {
    expect(manifest.dependencies?.["sharp"]).toBe("0.35.3");
    expect(manifest.devDependencies?.["sharp"]).toBeUndefined();
    expect(manifest.scripts?.["build:native-remote-desktop"])
      .toBe("node scripts/build-native-remote-desktop.mjs");
    expect(manifest.scripts?.build).toContain("pnpm build:native-remote-desktop");
    expect(manifest.scripts?.["package:dir"]).toContain("node scripts/build-native-remote-desktop.mjs");
    expect(manifest.scripts?.["package:artifacts"]).toContain("node scripts/build-native-remote-desktop.mjs");
    const packagedHelpers = config.extraResources.find(item => item.to === "native-remote-desktop")?.filter;
    for (const artifacts of Object.values(nativeArtifacts.REMOTE_NATIVE_DIGEST_ARTIFACTS)) {
      for (const artifact of artifacts) expect(packagedHelpers).toContain(artifact.name);
    }
    expect(nativeRemoteDesktopBuild).toContain("export function buildNativeRemoteDesktop(");
  });

  it("allows an explicit all-users protected installation while retaining the current-user default", () => {
    expect(config.nsis).toMatchObject({ oneClick: false, perMachine: false, selectPerMachineByDefault: false,
      allowElevation: true, allowToChangeInstallationDirectory: false, include: "resources/installer.nsh" });
    expect(existsSync(new URL("../resources/installer.nsh", import.meta.url))).toBe(true);
    expect(existsSync(new URL("../resources/installer-directory.nsh", import.meta.url))).toBe(true);
    expect(existsSync(new URL("../resources/installer-directory-messages.nsh", import.meta.url))).toBe(true);
  });

  it("binds native gamepad ownership to preload occurrences and the shared complete-exit barrier", () => {
    const ipcRegistration = desktopMain.slice(
      desktopMain.indexOf("function registerIpc(): void"),
      desktopMain.indexOf("function initializeNativeGamepad(): void")
    );
    expect(ipcRegistration).toContain("DESKTOP_CHANNELS.nativeGamepadCaptureDocument");
    expect(ipcRegistration).toContain("captureNativeGamepadDocumentForSender(event, parameters[0])");
    expect(ipcRegistration).toContain("assertNativeGamepadSender(event, parameters[0])");

    const nativeGamepadOwnership = desktopMain.slice(
      desktopMain.indexOf("function broadcastNativeGamepadSnapshot"),
      desktopMain.indexOf("function broadcastDedicatedHardwareState")
    );
    expect(nativeGamepadOwnership).toContain("nativeGamepadDocuments.isCurrent(contents, occurrence)");
    expect(nativeGamepadOwnership).toContain("nativeGamepadDocuments.capture(event.sender, claim)");
    expect(nativeGamepadOwnership).toContain("nativeGamepadDocuments.requireCurrent(event.sender, occurrence)");
    expect(nativeGamepadOwnership).toContain("const window = nativeGamepadApplicationWindowForContents(event.sender)");
    expect(nativeGamepadOwnership).toContain("if (window === undefined) return undefined;");
    const rejectedApplicationPreload = nativeGamepadOwnership.slice(
      nativeGamepadOwnership.indexOf("if (!isTrustedDesktopIpcSender(event)) {"),
      nativeGamepadOwnership.indexOf("installNativeGamepadWindowLifecycle(event.sender)")
    );
    expect(rejectedApplicationPreload).toContain("nativeGamepadDocuments.retire(event.sender)");
    expect(rejectedApplicationPreload.indexOf("nativeGamepadDocuments.retire(event.sender)"))
      .toBeLessThan(rejectedApplicationPreload.indexOf("return undefined"));
    expect(nativeGamepadOwnership).not.toContain("did-frame-navigate");

    const completeExit = desktopMain.slice(
      desktopMain.indexOf("async function stopManagedOrchestratorForCompleteExit"),
      desktopMain.indexOf("function subscribeDesktopQuitBlocked")
    );
    expect(completeExit).toContain("stopNativeGamepadForQuitHandoff");
    expect(completeExit).toContain("recoverNativeGamepadAfterQuitFailure()");

    const committedQuit = desktopMain.slice(
      desktopMain.indexOf('app.once("quit", () => {'),
      desktopMain.indexOf("// Do not top-level await Electron readiness")
    );
    expect(committedQuit).toContain("desktopLinkspan.dispose()");
    expect(committedQuit).not.toContain("nativeGamepadRuntime = undefined");
    expect(committedQuit).not.toContain("gamepadRuntime?.dispose()");
  });

  it("keeps reusable Desktop hosts through cancelable quit attempts", () => {
    const start = desktopMain.indexOf('app.on("before-quit"');
    const commit = desktopMain.indexOf('app.once("quit", () => {', start);
    const ready = desktopMain.indexOf("// Do not top-level await Electron readiness", commit);
    const admission = desktopMain.slice(start, commit);
    const teardown = desktopMain.slice(commit, ready);

    expect(admission).toContain("desktopDevicePeerAgentLifecycle?.shutdown()");
    for (const effect of ["desktopRemoteDesktopViewers.dispose()", "desktopDevicePeerAgentLifecycle?.dispose()",
      "globalVoiceShortcutRecovery.dispose()", "desktopNotifications.dispose()", "disposeDesktopUpdateLifecycle()"]) {
      expect(admission).not.toContain(effect);
      expect(teardown).toContain(effect);
    }
    const powerLifecycle = desktopMain.slice(desktopMain.indexOf("function installMicrophoneLifecycle()"),
      desktopMain.indexOf("function broadcastProviderModelRefreshLifecycle"));
    expect(powerLifecycle.match(/app\.once\("quit"/gu)).toHaveLength(2);
    expect(powerLifecycle).not.toContain('app.once("will-quit"');
  });

  it("compiles, packages, audits, and smoke-checks the isolated hardware utility entry", () => {
    expect(existsSync(new URL("../src/dedicated-hardware/utility-entry.ts", import.meta.url))).toBe(true);
    expect(tsconfig.include).toContain("src/**/*.ts");
    expect(config.files).toContain("dist/**/*.js");
    expect(packagedAudit).toContain('join("dist", "dedicated-hardware", "utility-entry.js")');
    expect(packagedSmoke).toContain('resolve(applicationRoot, "dist", "dedicated-hardware", "utility-entry.js")');
    expect(packagedSmoke).toContain("canonicalRegularFileExists(entry)");
    expect(packagedSmoke).toContain("function canonicalRegularFileExists(path)");
  });

  it("requires the full system-handoff journey unless Inspector scope is explicit", () => {
    expect(packagedSmoke).toContain('JOKO_DESKTOP_SMOKE_SCOPE: smokeScope');
    expect(packagedSmoke).toContain('value !== "--inspector"');
    expect(packagedSmoke).toContain('"system_handoff_cold_argv_ingress"');
    expect(packagedSmoke).toContain('"system_handoff_cancelled_navigation_preserved"');
    expect(packagedSmoke).toContain('"system_handoff_failed_document_request_injected"');
    expect(packagedSmoke).toContain('"system_handoff_failed_document_load_stopped"');
    expect(packagedSmoke).toContain('"system_handoff_failed_navigation_preserved"');
    expect(packagedSmoke).toContain('"system_handoff_second_instance_delivery_acknowledged"');
    expect(packagedSmoke).toContain('"system_handoff_second_instance_acknowledged"');
    expect(packagedSmoke).toContain('process.platform === "darwin" ? ["system_handoff_dock_restored", "system_handoff_dock_icons_verified"]');
    expect(packagedSmoke).toContain('"system_handoff_tray_reopened"');
    expect(packagedSmoke).toContain('"JOKO_DESKTOP_SYSTEM_HANDOFF_SMOKE_OK"');
  });

  it("ships the preload-captured main Document occurrence lifecycle", () => {
    expect(config.files).toContain("dist/**/*.js");
    expect(desktopMain).toContain("DesktopMainDocumentOccurrenceAuthority");
    expect(desktopMain).toContain('from "./main-document-occurrence.js";');
    expect(desktopMain).toContain("captureMainApplicationDocumentOccurrenceForSender(event, parameters[0])");
    expect(desktopMain).toContain("const capture = mainWindowDocuments.capture(contents, claim);");
    const captureComposition = desktopMain.slice(
      desktopMain.indexOf("const capture = mainWindowDocuments.capture(contents, claim);"),
      desktopMain.indexOf("return capture.current.occurrence;")
    );
    expect(captureComposition).toContain("if (capture.created)");
    expect(captureComposition.indexOf("desktopDeepLinkDelivery.resetRenderer();"))
      .toBeGreaterThan(captureComposition.indexOf("if (capture.created)"));
    expect(desktopMain).not.toContain(
      "window.webContents.isDestroyed() || window.webContents.isLoading()"
    );
    const failedDocumentProbe = desktopMain.slice(
      desktopMain.indexOf("const originalUrl = contents.getURL();"),
      desktopMain.indexOf('recordPackagedSmokeProgress("system_handoff_failed_navigation_preserved");')
    );
    expect(failedDocumentProbe).not.toContain("contents.session.clearCache()");
    expect(failedDocumentProbe).toContain("contents.loadURL(originalUrl, {");
    expect(failedDocumentProbe).toContain("extraHeaders: `${PACKAGED_SMOKE_FAILED_DOCUMENT_HEADER}: 1\\n");
    expect(failedDocumentProbe).toContain('postData: [{ type: "rawData", bytes: Buffer.from([0]) }]');
    expect(failedDocumentProbe).toContain("failedDocumentRequestInjected,");
    expect(failedDocumentProbe).toContain("if (!loadRejected ||");
    expect(failedDocumentProbe).toContain("await waitForPackagedSmokeFailedDocumentLoadStop(contents);");
    expect(failedDocumentProbe).not.toContain('"did-fail-provisional-load"');
    expect(failedDocumentProbe.indexOf("armPackagedSmokeFailedMainDocumentRequest()"))
      .toBeLessThan(failedDocumentProbe.indexOf("contents.loadURL(originalUrl, {"));
    expect(failedDocumentProbe.indexOf("failedDocumentRequestInjected,"))
      .toBeLessThan(failedDocumentProbe.indexOf("const loadRejected ="));
    expect(desktopMain).toContain("resolvePackagedSmokeFailedMainDocumentRequest");
    expect(desktopMain).toContain('request.method === "POST"');
    expect(desktopMain).toContain('request.headers.get(PACKAGED_SMOKE_FAILED_DOCUMENT_HEADER) === "1"');
    expect(desktopMain).toContain("return new Response(null, {");
    expect(desktopMain).toContain("status: 204,");
    expect(desktopMain).toContain("resolveRequest?.();");
    expect(desktopMain).toContain('removeListener("did-fail-load", failInitialPackagedSmokeLoad)');

    const runtimeMonitorRetirement = desktopMain.slice(
      desktopMain.indexOf("async function destroyRuntimeProcessMonitorWindowAndWait("),
      desktopMain.indexOf("function waitForRuntimeProcessMonitorIpcTurn()")
    );
    expect(runtimeMonitorRetirement).toContain("const expectedContents = expectedWindow.webContents;");
    expect(runtimeMonitorRetirement).toContain("beginRuntimeProcessMonitorWindowRetirementObservation(");
    expect(runtimeMonitorRetirement).toContain("destroyRetiredRuntimeProcessMonitorWindow(retirement)");
    expect(runtimeMonitorRetirement).toContain("await nativeRetirement.wait();");
    expect(runtimeMonitorRetirement).not.toContain("expectedContents.close(");
    expect(runtimeMonitorRetirement).not.toContain("forcefullyCrashRenderer");
    expect(desktopMain).toContain("const monitorContents = window.webContents;");
    expect(desktopMain).toContain("runtimeProcessMonitorBroker.retireEndpoint(monitorContents);");
    expect(desktopMain).not.toContain("runtimeProcessMonitorBroker.retireEndpoint(window.webContents);");

    const documentCapture = desktopMain.slice(
      desktopMain.indexOf("function captureMainApplicationDocumentOccurrenceForSender("),
      desktopMain.indexOf("function assertCurrentMainApplicationDocumentSender(")
    );
    expect(documentCapture).toContain("if (!isTrustedDesktopIpcSender(event)) {");
    expect(documentCapture).toContain("retireMainWindowDocument(window, event.sender);");
    expect(documentCapture).toContain("releaseDesktopAttentionSource(event.sender.id);");
  });

  it("bounds and cleans every smoke process while rejecting stale unpacked app code", () => {
    expect(packagedSmoke).toContain("readPackagedSmokeTimeout(process.env.JOKO_DESKTOP_SMOKE_TIMEOUT_MS, smokeScope)");
    expect(desktopMain).toContain("const packagedSmokeTimeoutMs = readPackagedSmokeTimeout(");
    expect(packagedSmoke).toContain("JOKO_DESKTOP_SMOKE_TIMEOUT_MS: String(timeoutMs)");
    expect(desktopMain).toContain('process.env["JOKO_DESKTOP_SMOKE_TIMEOUT_MS"]');
    expect(desktopMain).toContain("}, packagedSmokeTimeoutMs);");
    expect(desktopMain).toContain("Math.max(30_000, packagedSmokeTimeoutMs - 30_000)");
    expect(desktopMain).toContain("Date.now() + ${packagedSmokeManagedReadyTimeoutMs}");
    expect(packagedSmoke).toContain("smokeDeadline = Date.now() + timeoutMs");
    expect(packagedSmoke).toContain("async function terminateChildTree(child, options = {})");
    expect(packagedSmoke).toContain("await Promise.allSettled([secondInstance])");
    expect(packagedSmoke).toContain("function removeMarkerDirectory(directory)");
    expect(packagedSmoke).toContain("assertUnpackedArtifactFresh(executable)");
    expect(packagedSmoke).toContain("comparePackagedApplicationMirror(sourceRoot, artifactRoot)");
    expect(packagedSmoke).toContain("compareConfiguredExtraResourceMirrors({");
    expect(packagedSmokeHelpers).toContain("function collectOwnedArtifactFiles(");
    expect(packagedSmokeHelpers).toContain('new Set([".DS_Store", ".gitkeep"])');
    expect(packagedSmokeHelpers).toContain("function filesHaveEqualContents(");
    expect(packagedSmokeHelpers).toContain("readExact(leftDescriptor");
    expect(packagedSmokeHelpers).toContain("await options.cleanupTemporaryDirectory()");
    expect(packagedSmokeHelpers.indexOf("await options.cleanupTemporaryDirectory()"))
      .toBeLessThan(packagedSmokeHelpers.indexOf("await options.emitSuccess(payload)"));
    expect(packagedSmoke).toContain("readManagedConnectionMetadata(managedConnectionPath)");
    expect(packagedSmoke).toContain("readManagedRuntimeProcessMarker(managedRuntimeProcessPath)");
    expect(packagedSmoke).toContain("managedRuntimeProcessStopped");
    expect(desktopMain).toContain('`${packagedSmokeResultPath}.managed-process.json`');
    expect(desktopMain.indexOf("writePackagedSmokeManagedRuntimeProcess(runtime)"))
      .toBeLessThan(desktopMain.indexOf("authKey = runtime.takeAuthKey()"));
    expect(packagedSmoke).toContain("pnpm build:desktop:unpacked");
    expect(packagedSmoke).toContain('"JOKO_DESKTOP_INSPECTOR_SMOKE_OK"');
  });

  it("builds and audits the minimal standalone runtime-diagnostics preload", () => {
    expect(manifest.scripts?.build).toContain("node --check dist/runtime-process-monitor-preload.cjs");
    expect(config.files).toContain("dist/**/*.cjs");
    expect(packagedAudit).toContain('join("dist", "runtime-process-monitor-preload.cjs")');
    expect(runtimeProcessMonitorPreload).toContain(
      'contextBridge.exposeInMainWorld("jokoRuntimeProcessDiagnostics", api)'
    );
    expect(runtimeProcessMonitorPreload).not.toContain('exposeInMainWorld("jokoDesktop"');
    expect(runtimeProcessMonitorPreload).not.toContain("sendSync(");
    expect([...runtimeProcessMonitorPreload.matchAll(/"(joko:[^"]+)"/gu)].map((match) => match[1]).sort())
      .toEqual([
        "joko:runtime-process-diagnostics:owner:get",
        "joko:runtime-process-diagnostics:request",
        "joko:runtime-process-diagnostics:response",
        "joko:runtime-process-diagnostics:retired",
        "joko:runtime-process-diagnostics:retired:acknowledge",
        "joko:runtime-process-monitor:sample-desktop",
        "joko:window:close",
        "joko:window:minimize",
        "joko:window:set-zoom-factor",
        "joko:window:toggle-maximize"
      ]);
  });

  it("has no redistributable hardware SDK input and audits only its fixed resources directory", () => {
    expect(existsSync(new URL("../resources/dedicated-hardware-sdk", import.meta.url))).toBe(false);
    expect(config.extraResources.some(({ from, to }) =>
      from.includes("dedicated-hardware-sdk") || to.includes("dedicated-hardware-sdk")
    )).toBe(false);
    expect(packagedAudit).toContain("const APPROVED_DEDICATED_HARDWARE_SDK_ARTIFACTS = Object.freeze([])");
    expect(packagedAudit).toContain("resolve(resourcesRoot, DEDICATED_HARDWARE_SDK_DIRECTORY)");
  });

  it("uses the existing Joko-owned vector and emits installable plus unpackable platform targets", () => {
    expect(config.directories).toEqual({ output: "release", buildResources: "../../packages/brand-assets/src" });
    expect(existsSync(new URL("../../../packages/brand-assets/src/icon-light.svg", import.meta.url))).toBe(true);
    expect(config.win).toMatchObject({ icon: "icon-light.svg", forceCodeSigning: false, target: ["nsis", "zip"] });
    expect(config.mac).toMatchObject({ icon: "icon-light.svg", hardenedRuntime: true,
      sign: "scripts/sign-mac-native-credentials.cjs", target: ["dmg", "zip"] });
    expect(config.linux).toMatchObject({ icon: "icon-light.svg", target: ["AppImage", "tar.gz"] });
  });
});
