import { resolve } from "node:path";

import { describe, expect, it, vi } from "vitest";
import { ANDROID_TEXT_CORPUS } from "./i18n/input.test-fixture.js";

import {
  AdbCliAdapter,
  escapeAdbInputText,
  normalizeAdbEndpoint,
  parseAdbDevices,
  parseAndroidUiNodes,
  type AndroidArtifactFileSystem
} from "./adb-adapter.js";
import type {
  AndroidCommandRequest,
  AndroidCommandResult,
  AndroidCommandRunner
} from "./process-runner.js";
import { AndroidToolProvider } from "./provider.js";
import { AndroidAutomationRuntime } from "./runtime.js";

describe("ADB parsers and validators", () => {
  it("parses long device output and drops malformed serials", () => {
    expect(parseAdbDevices([
      "* daemon started successfully",
      "List of devices attached",
      "emulator-5554 device product:sdk model:Pixel_8 device:emu transport_id:4",
      "192.0.2.3:5555 offline transport_id:5",
      "bad/serial device",
      "USB_123 unauthorized usb:3-1"
    ].join("\n"))).toEqual([
      {
        serial: "emulator-5554",
        state: "device",
        product: "sdk",
        model: "Pixel_8",
        device: "emu",
        transportId: "4"
      },
      { serial: "192.0.2.3:5555", state: "offline", transportId: "5" },
      { serial: "USB_123", state: "unauthorized", usb: "3-1" }
    ]);
  });

  it("normalizes network endpoints without accepting URL or shell syntax", () => {
    expect(normalizeAdbEndpoint("Example.test")).toBe("example.test:5555");
    expect(normalizeAdbEndpoint("192.0.2.4:62001")).toBe("192.0.2.4:62001");
    expect(normalizeAdbEndpoint("[2001:db8::1]:5556")).toBe("[2001:db8::1]:5556");
    for (const invalid of [
      "https://example.test:5555",
      "person@example.test:5555",
      "example.test:0",
      "example.test:99999",
      "example.test:5555;whoami",
      "-s"
    ]) expect(() => normalizeAdbEndpoint(invalid)).toThrow(/endpoint/iu);
  });

  it("accepts only the restricted text alphabet and protects the reserved space sequence", () => {
    expect(escapeAdbInputText("hello world@example.test")).toBe("hello%sworld@example.test");
    expect(() => escapeAdbInputText("already%sspace")).toThrow(/unsupported/iu);
    expect(() => escapeAdbInputText("quote'and&shell")).toThrow(/unsupported/iu);
    expect(() => escapeAdbInputText(ANDROID_TEXT_CORPUS.unsupportedInput)).toThrow(/unsupported/iu);
  });

  it("redacts password nodes and bounds the UI tree", () => {
    const passwordNode = '<node text="hunter2" content-desc="Password: hunter2" resource-id="app:id/password" password="true" clickable="true" enabled="true" bounds="[0,0][100,40]"/>';
    const ordinary = Array.from({ length: 205 }, (_value, index) =>
      `<node text="Item ${index}" clickable="true" enabled="true" bounds="[0,${index + 1}][100,${index + 2}]"/>`).join("");
    const parsed = parseAndroidUiNodes(`<hierarchy>${passwordNode}${ordinary}</hierarchy>`);

    expect(parsed.nodes).toHaveLength(200);
    expect(parsed.truncated).toBe(true);
    expect(parsed.nodes[0]).toMatchObject({
      index: 1,
      text: "[REDACTED]",
      contentDescription: "[REDACTED]",
      password: true
    });
    expect(JSON.stringify(parsed)).not.toContain("hunter2");
  });

  it("decodes complete UI text and descriptions once while preserving illegal XML character references", () => {
    const invalid = "Invalid &#0; &#1; &#xD800; &#55296; &#xDFFF; &#xFFFE; &#x110000; &#1114112; end";
    const xml = '<hierarchy><node text="Complete canonical music description&#10;第二段保留完整内容" '
      + 'content-desc="Cover&#xA;封面 &#x1F3B5; &#128512; &quot;detail&quot; &apos;tag&apos; &lt;label&gt; '
      + '&amp;#10; &#38;#10; &amp;#xA; &amp;amp;" bounds="[0,0][100,40]"/>'
      + `<node text="${invalid}" bounds="[0,40][100,80]"/></hierarchy>`;

    expect(parseAndroidUiNodes(xml).nodes).toMatchObject([
      { text: "Complete canonical music description\n第二段保留完整内容",
        contentDescription: "Cover\n封面 🎵 😀 \"detail\" 'tag' <label> &#10; &#10; &#xA; &amp;" },
      { text: invalid }
    ]);
  });
});

describe("AdbCliAdapter", () => {
  it("rejects generic version output from an unavailable ADB candidate", async () => {
    const runner = queuedRunner([result("Local tool version 2.0.0\n")]);
    const adapter = new AdbCliAdapter({ executablePath: "adb", runner });
    await expect(adapter.probe()).rejects.toMatchObject({ code: "adb_not_found" });
  });

  it("probes, lists devices, and runs allowlisted direct actions", async () => {
    const runner = queuedRunner([
      result("Android Debug Bridge version 1.0.41\nVersion 35.0.2\n"),
      result("List of devices attached\nemulator-5554 device model:Pixel\n"),
      result(""),
      result(""),
      result(""),
      result("Starting: Intent")
    ]);
    const adapter = new AdbCliAdapter({ executablePath: "adb", runner });

    await expect(adapter.probe()).resolves.toBe("Android Debug Bridge version 1.0.41");
    await expect(adapter.listDevices()).resolves.toEqual([
      { serial: "emulator-5554", state: "device", model: "Pixel" }
    ]);
    await adapter.tap("emulator-5554", { x: 10, y: 20 });
    await adapter.swipe("emulator-5554", { x: 1, y: 2 }, { x: 3, y: 4 }, 300);
    await expect(adapter.pressKey("emulator-5554", "BACK")).resolves.toBe(4);
    await expect(adapter.launchApp("emulator-5554", "com.example.app", ".MainActivity"))
      .resolves.toBe("Starting: Intent");

    expect(argumentsFor(runner)).toEqual([
      ["version"],
      ["devices", "-l"],
      ["-s", "emulator-5554", "shell", "input", "tap", "10", "20"],
      ["-s", "emulator-5554", "shell", "input", "swipe", "1", "2", "3", "4", "300"],
      ["-s", "emulator-5554", "shell", "input", "keyevent", "4"],
      ["-s", "emulator-5554", "shell", "am", "start", "-n", "com.example.app/.MainActivity"]
    ]);
    expect(runner.run).toHaveBeenCalledWith(expect.objectContaining({ command: "adb" }));
  });

  it("captures a PNG snapshot, uses actual PNG dimensions, parses app focus, and redacts UI secrets", async () => {
    const png = pngBuffer(1080, 2400);
    const xml = [
      "UI hierarchy dumped to: /dev/tty",
      "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\" ?>",
      '<hierarchy><node text="typed-value" content-desc="password=typed-value" password="true" clickable="true" enabled="true" bounds="[20,100][220,200]"/>'
        + '<node text="secret>suffix" content-desc="private-detail" password="true" bounds="[0,0][20,20]"/></hierarchy>'
    ].join("\n");
    const runner = queuedRunner([
      result("Physical size: 1440x3200\nOverride size: 1080x2400"),
      result("Physical density: 560\nOverride density: 420"),
      result("mCurrentFocus=Window{abc u0 com.example.app/.MainActivity}"),
      result("", "", 0, png),
      result(xml)
    ]);
    const adapter = new AdbCliAdapter({ executablePath: "adb", runner, now: () => 1234 });

    const snapshot = await adapter.snapshot("emulator-5554");

    expect(snapshot).toMatchObject({
      deviceSerial: "emulator-5554",
      screen: { width: 1080, height: 2400, density: 420 },
      currentApp: { packageName: "com.example.app", activity: ".MainActivity" },
      screenshot: { mimeType: "image/png", byteLength: 24 },
      nodes: [{ text: "[REDACTED]", contentDescription: "[REDACTED]", password: true }],
      capturedAt: 1234
    });
    expect(snapshot.screenshot.dataBase64).toBe(png.toString("base64"));
    expect(snapshot.rawUiXml).toContain('<hierarchy><node text="[REDACTED]"');
    expect(snapshot.rawUiXml).not.toContain("typed-value");
    expect(snapshot.rawUiXml).not.toContain("secret>suffix");
    expect(snapshot.rawUiXml).not.toContain("private-detail");
    expect(argumentsFor(runner)[3]).toEqual([
      "-s", "emulator-5554", "exec-out", "screencap", "-p"
    ]);
    expect(runner.run).toHaveBeenNthCalledWith(4, expect.objectContaining({
      stdoutMode: "binary",
      maximumStdoutBytes: 24 * 1024 * 1024
    }));
  });

  it("taps an authorized device by coordinate even while its screenshot command fails", async () => {
    const serial = "emulator-5554";
    const runner: AndroidCommandRunner = {
      run: vi.fn(async (request: AndroidCommandRequest) => {
        switch (request.arguments?.join(" ")) {
          case "version": return result("Android Debug Bridge version 1.0.41");
          case "devices -l": return result(`List of devices attached\n${serial} device model:Pixel`);
          case `-s ${serial} shell dumpsys window displays`:
            return result("Display: mDisplayId=0 rootTasks=1\n  init=1080x1920 420dpi cur=1080x1920 app=1080x1790");
          case `-s ${serial} shell wm size`: return result("Physical size: 1080x1920");
          case `-s ${serial} shell wm density`: return result("Physical density: 420");
          case `-s ${serial} shell dumpsys window windows`: return result("mCurrentFocus=Window{abc u0 com.example.app/.MainActivity}");
          case `-s ${serial} shell input tap 20 30`: return result("");
          case `-s ${serial} exec-out screencap -p`: return result("", "screenshot unavailable", 1);
          default: throw new Error("Unexpected ADB invocation.");
        }
      })
    };
    const adapter = new AdbCliAdapter({ executablePath: "adb", runner });
    const runtime = new AndroidAutomationRuntime({ platform: "linux", adapter, portProbe: async () => true });
    const provider = new AndroidToolProvider({ runtime });

    const tap = await provider.callTool("task", "tap", { device_serial: serial, x: 20, y: 30 });
    expect(tap.isError).toBeUndefined();
    const payload = tap.content[0];
    if (payload?.type !== "text") throw new Error("Expected a text tap receipt.");
    expect(JSON.parse(payload.text)).toEqual({ ok: true, data: { device_serial: serial, x: 20, y: 30 } });
    expect(runtime.cachedSnapshotCount).toBe(0);
    expect(argumentsFor(runner).filter(args => args[0] === "-s")).toEqual([
      ["-s", serial, "shell", "dumpsys", "window", "displays"],
      ["-s", serial, "shell", "input", "tap", "20", "30"]
    ]);
    await expect(runtime.snapshot({ sessionId: "task", deviceSerial: serial })).rejects.toMatchObject({
      code: "command_failed", message: "screenshot unavailable"
    });
  });

  it("uses the rotated size of the primary display and falls back to the configured size when its dump is unavailable", async () => {
    const runner = queuedRunner([
      result("Display: mDisplayId=2 rootTasks=1\n  cur=480x640\nDisplay: mDisplayId=0 rootTasks=1\n  init=1080x1920 420dpi cur=1920x1080 app=1920x982"),
      result("", "window data unavailable", 1),
      result("Physical size: 1080x1920\nOverride size: 900x1600")
    ]);
    const adapter = new AdbCliAdapter({ executablePath: "adb", runner });
    await expect(adapter.readScreenSize("emulator-5554")).resolves.toEqual({ width: 1920, height: 1080 });
    await expect(adapter.readScreenSize("emulator-5554")).resolves.toEqual({ width: 900, height: 1600 });
  });

  it("keeps screenshots usable when UI dump fails", async () => {
    const runner = queuedRunner([
      result("Physical size: 100x200"),
      result("Physical density: 320"),
      result(""),
      result(""),
      result(""),
      result("", "", 0, pngBuffer(100, 200)),
      result("", "password=do-not-return", 1)
    ]);
    const adapter = new AdbCliAdapter({ executablePath: "adb", runner });

    await expect(adapter.snapshot("serial1")).resolves.toMatchObject({
      nodes: [],
      uiDumpError: "password=[REDACTED]"
    });
  });

  it.each([
    "topResumedActivity=ActivityRecord{abc u0 com.example.chat/.MainActivity t12}",
    "mResumedActivity: ActivityRecord{abc u0 com.example.chat/.MainActivity t12}"
  ])("falls back to dumpsys activity activities when window focus is missing (%s)", async (activityFocus) => {
    const fallbackRunner = queuedRunner([
      result("Physical size: 100x200"),
      result("Physical density: 320"),
      result("mCurrentFocus=null"),
      result("Display: mDisplayId=0\n  mCurrentFocus=Window{abc u0 com.example.other/.WrongDisplay}\n"
        + "Display: mDisplayId=2\n  mFocusedApp=ActivityRecord{xyz u0 com.example.aux/.Presentation t21}"),
      result(activityFocus),
      result("", "", 0, pngBuffer(100, 200)),
      result('<?xml version="1.0"?><hierarchy></hierarchy>')
    ]);
    const fallbackAdapter = new AdbCliAdapter({ executablePath: "adb", runner: fallbackRunner });

    await expect(fallbackAdapter.snapshot("serial1")).resolves.toMatchObject({
      currentApp: {
        packageName: "com.example.chat",
        activity: ".MainActivity"
      }
    });
    expect(argumentsFor(fallbackRunner)).toContainEqual(["-s", "serial1", "shell", "dumpsys", "activity", "activities"]);
  });

  it("reads the top focused display from the WindowManager when focus is absent from the window list", async () => {
    const runner = queuedRunner([
      result("Physical size: 100x200"),
      result("Physical density: 320"),
      result("WINDOW MANAGER WINDOWS (dumpsys window windows)\n  mTopFocusedDisplayId=3"),
      result("WINDOW MANAGER DISPLAY CONTENTS (dumpsys window displays)\n"
        + " Display: mDisplayId=0\n  mCurrentFocus=Window{abc u0 com.example.other/.WrongDisplay}\n"
        + " Display: mDisplayId=3 (organized)\n  mCurrentFocus=Window{def u0 com.example.direct/.HomeActivity}\n"
        + "  mFocusedApp=ActivityRecord{xyz u0 com.example.background/.OtherActivity t20}"),
      result("", "", 0, pngBuffer(100, 200)),
      result('<?xml version="1.0"?><hierarchy></hierarchy>')
    ]);
    const adapter = new AdbCliAdapter({ executablePath: "adb", runner });

    await expect(adapter.snapshot("serial1")).resolves.toMatchObject({
      currentApp: { packageName: "com.example.direct", activity: ".HomeActivity" }
    });
    expect(argumentsFor(runner).filter(args => args[3] === "dumpsys")).toEqual([
      ["-s", "serial1", "shell", "dumpsys", "window", "windows"],
      ["-s", "serial1", "shell", "dumpsys", "window", "displays"]
    ]);
  });

  it("prefers current window focus over the focused app and skips the activity query", async () => {
    const directRunner = queuedRunner([
      result("Physical size: 100x200"),
      result("Physical density: 320"),
      result("mFocusedApp=ActivityRecord{def u0 com.example.background/.OtherActivity t20}\nmCurrentFocus=Window{abc u0 com.example.direct/.HomeActivity}"),
      result("", "", 0, pngBuffer(100, 200)),
      result('<?xml version="1.0"?><hierarchy></hierarchy>')
    ]);
    const directAdapter = new AdbCliAdapter({ executablePath: "adb", runner: directRunner });

    await expect(directAdapter.snapshot("serial1")).resolves.toMatchObject({
      currentApp: {
        packageName: "com.example.direct",
        activity: ".HomeActivity"
      }
    });
    expect(argumentsFor(directRunner)).not.toContainEqual(["-s", "serial1", "shell", "dumpsys", "activity", "activities"]);
  });

  it("installs only real APK files under approved roots and does not return their path", async () => {
    const root = resolve("D:\\approved-artifacts");
    const apk = resolve(root, "application.apk");
    const fileSystem: AndroidArtifactFileSystem = {
      realpath: vi.fn(async (path) => resolve(path)),
      stat: vi.fn(async () => ({ size: 1024, isFile: () => true }))
    };
    const runner = queuedRunner([result(`Success ${apk}`)]);
    const adapter = new AdbCliAdapter({
      executablePath: "adb",
      runner,
      artifactRoots: [root],
      fileSystem
    });

    const output = await adapter.installArtifact("serial1", apk, {
      replace: true,
      grantRuntimePermissions: true
    });

    expect(argumentsFor(runner)).toEqual([["-s", "serial1", "install", "-r", "-g", apk]]);
    expect(output).toBe("Success [PATH]");
    expect(output).not.toContain("approved-artifacts");
  });

  it("rejects traversal, symlink escapes, wrong extensions, empty files, and oversized APKs", async () => {
    const root = resolve("D:\\approved-artifacts");
    const runner = queuedRunner([]);
    const outsideAdapter = new AdbCliAdapter({
      executablePath: "adb",
      runner,
      artifactRoots: [root],
      fileSystem: {
        realpath: async (path) => path === root ? root : resolve("D:\\outside\\application.apk"),
        stat: async () => ({ size: 1, isFile: () => true })
      }
    });
    await expect(outsideAdapter.installArtifact("serial1", resolve(root, "link.apk")))
      .rejects.toMatchObject({ code: "artifact_outside_roots" });

    const wrongExtension = new AdbCliAdapter({
      executablePath: "adb",
      runner,
      artifactRoots: [root],
      fileSystem: {
        realpath: async (path) => resolve(path),
        stat: async () => ({ size: 1, isFile: () => true })
      }
    });
    await expect(wrongExtension.installArtifact("serial1", resolve(root, "application.txt")))
      .rejects.toMatchObject({ code: "artifact_invalid" });

    const tooLarge = new AdbCliAdapter({
      executablePath: "adb",
      runner,
      artifactRoots: [root],
      maximumApkBytes: 10,
      fileSystem: {
        realpath: async (path) => resolve(path),
        stat: async () => ({ size: 11, isFile: () => true })
      }
    });
    await expect(tooLarge.installArtifact("serial1", resolve(root, "application.apk")))
      .rejects.toMatchObject({ code: "artifact_too_large" });
    expect(runner.run).not.toHaveBeenCalled();
  });

  it("rejects arbitrary packages, activities, keys, serials, and coordinates before spawning", async () => {
    const runner = queuedRunner([]);
    const adapter = new AdbCliAdapter({ executablePath: "adb", runner });

    await expect(adapter.launchApp("serial1", "not-a-package"))
      .rejects.toMatchObject({ code: "unsafe_input" });
    await expect(adapter.launchApp("serial1", "com.example.app", "bad;activity"))
      .rejects.toMatchObject({ code: "unsafe_input" });
    await expect(adapter.pressKey("serial1", "VOLUME_UP" as never))
      .rejects.toMatchObject({ code: "unsupported_key" });
    await expect(adapter.tap("-s", { x: 0, y: 0 }))
      .rejects.toMatchObject({ code: "invalid_device_serial" });
    await expect(adapter.swipe("serial1", { x: -1, y: 0 }, { x: 1, y: 1 }, 300))
      .rejects.toMatchObject({ code: "invalid_coordinate" });
    expect(runner.run).not.toHaveBeenCalled();
  });
});

function queuedRunner(items: readonly AndroidCommandResult[]): AndroidCommandRunner & {
  readonly run: ReturnType<typeof vi.fn<(request: AndroidCommandRequest) => Promise<AndroidCommandResult>>>;
} {
  const queue = [...items];
  return {
    run: vi.fn(async () => {
      const next = queue.shift();
      if (next === undefined) throw new Error("Unexpected ADB invocation.");
      return next;
    })
  };
}

function argumentsFor(runner: AndroidCommandRunner): readonly (readonly string[])[] {
  return (runner.run as ReturnType<typeof vi.fn>).mock.calls.map((call) =>
    (call[0] as AndroidCommandRequest).arguments ?? []);
}

function result(
  stdout: string,
  stderr = "",
  exitCode = 0,
  stdoutBuffer?: Buffer
): AndroidCommandResult {
  return {
    stdout,
    ...(stdoutBuffer === undefined ? {} : { stdoutBuffer }),
    stderr,
    stdoutTruncated: false,
    stderrTruncated: false,
    exitCode,
    signal: null
  };
}

function pngBuffer(width: number, height: number): Buffer {
  const buffer = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buffer, 0);
  buffer.write("IHDR", 12, "ascii");
  buffer.writeUInt32BE(width, 16);
  buffer.writeUInt32BE(height, 20);
  return buffer;
}
