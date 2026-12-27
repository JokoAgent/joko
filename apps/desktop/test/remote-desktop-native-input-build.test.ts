import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it, vi } from "vitest";
import { resolveDesktopRemoteDesktopInputBinary } from "../src/remote-desktop-input.js";

const development = vi.hoisted(() => ({ appPath: "", userData: "", compile: vi.fn() }));
vi.mock("electron", () => ({ app: { isPackaged: false, getAppPath: () => development.appPath, getPath: () => development.userData }, screen: {} }));
vi.mock("node:fs/promises", { spy: true });
vi.mock("node:child_process", async importOriginal => {
  const original = await importOriginal<typeof import("node:child_process")>();
  const { promisify } = await import("node:util");
  return { ...original, execFile: Object.assign(vi.fn(), { [promisify.custom]: development.compile }) };
});

it("keeps the macOS development helper cache tied to the source bytes and executable compiled into it", async () => {
  const actualFs = await vi.importActual<typeof fs>("node:fs/promises");
  const root = await fs.mkdtemp(join(tmpdir(), "joko-input-helper-"));
  development.appPath = join(root, "application");
  development.userData = join(root, "user-data");
  const sourceRoot = join(development.appPath, "native", "remote-desktop");
  const main = join(sourceRoot, "macos-input.swift"), caller = join(sourceRoot, "macos-caller.swift");
  const windowOwnership = join(sourceRoot, "macos-window-ownership.swift");
  const lockKeys = join(sourceRoot, "macos-lock-keys.swift");
  const firstExecutable = "/Applications/Joko Source.app/Contents/MacOS/Joko";
  const secondExecutable = "/Applications/Joko New.app/Contents/MacOS/Joko";
  let executable = firstExecutable;
  vi.stubGlobal("process", new Proxy(process, { get(target, property) {
    if (property === "platform") return "darwin";
    if (property === "execPath") return executable;
    return Reflect.get(target, property);
  } }));
  const initialCaller = 'let caller = "REMOTE_DESKTOP_INPUT_DEVELOPMENT_EXECUTABLE"';
  const updatedCaller = "// Updated caller\n" + initialCaller;
  const originalPolicy = "// Original window ownership";
  const updatedPolicy = "// Updated window ownership";
  const latestPolicy = "// Latest window ownership";
  const programs: string[] = [];
  const policies: string[] = [];
  const buttons: string[] = [];
  development.compile.mockImplementation(async (command: string, args: string[]) => {
    expect(command).toBe("xcrun");
    const staged = args.find(arg => arg.endsWith("main.swift"))!;
    const stagedPolicy = args.find(arg => arg.endsWith("macos-window-ownership.swift"));
    expect(stagedPolicy).toBe(join(dirname(staged), "macos-window-ownership.swift"));
    expect(args).toContain("REMOTE_DESKTOP_INPUT_DEVELOPMENT");
    programs.push(await fs.readFile(staged, "utf8"));
    policies.push(await fs.readFile(stagedPolicy!, "utf8"));
    const stagedKeys = join(dirname(staged), "macos-lock-keys.swift");
    expect(args).toContain(stagedKeys);
    buttons.push(await fs.readFile(stagedKeys, "utf8"));
    await fs.writeFile(args[args.indexOf("-o") + 1]!, "fixture helper");
  });
  try {
    await fs.mkdir(sourceRoot, { recursive: true });
    await fs.writeFile(main, "// Original input");
    await fs.writeFile(caller, initialCaller);
    await fs.writeFile(windowOwnership, originalPolicy);
    await fs.writeFile(lockKeys, "// Original lock button");
    vi.mocked(fs.access).mockImplementationOnce(async (path, mode) => {
      await fs.writeFile(main, "// Updated input");
      await fs.writeFile(caller, updatedCaller);
      await fs.writeFile(windowOwnership, updatedPolicy);
      await fs.writeFile(lockKeys, "// Updated lock button");
      await actualFs.access(path, mode);
    });

    const original = await resolveDesktopRemoteDesktopInputBinary();
    const updated = await resolveDesktopRemoteDesktopInputBinary();
    expect(updated).not.toBe(original);
    await fs.writeFile(windowOwnership, latestPolicy);
    await expect(resolveDesktopRemoteDesktopInputBinary(false)).rejects.toThrow("REMOTE_DESKTOP_INPUT_NOT_PREPARED");
    const changedPolicy = await resolveDesktopRemoteDesktopInputBinary();
    expect(changedPolicy).not.toBe(updated);
    executable = secondExecutable;
    await expect(resolveDesktopRemoteDesktopInputBinary(false)).rejects.toThrow("REMOTE_DESKTOP_INPUT_NOT_PREPARED");
    const relocated = await resolveDesktopRemoteDesktopInputBinary();
    expect(relocated).not.toBe(changedPolicy);
    executable = firstExecutable;
    await expect(resolveDesktopRemoteDesktopInputBinary(false)).resolves.toBe(changedPolicy);
    const firstIdentity = Buffer.from(firstExecutable).toString("base64");
    const secondIdentity = Buffer.from(secondExecutable).toString("base64");
    expect(programs).toEqual([
      `let caller = "${firstIdentity}"\n// Original input`,
      `// Updated caller\nlet caller = "${firstIdentity}"\n// Updated input`,
      `// Updated caller\nlet caller = "${firstIdentity}"\n// Updated input`,
      `// Updated caller\nlet caller = "${secondIdentity}"\n// Updated input`
    ]);
    expect(policies).toEqual([originalPolicy, updatedPolicy, latestPolicy, latestPolicy]);
    expect(buttons).toEqual(["// Original lock button", ...Array(3).fill("// Updated lock button")]);
    await fs.writeFile(lockKeys, "// Latest lock button");
    await expect(resolveDesktopRemoteDesktopInputBinary(false)).rejects.toThrow("REMOTE_DESKTOP_INPUT_NOT_PREPARED");
    expect(await resolveDesktopRemoteDesktopInputBinary()).not.toBe(changedPolicy);
    expect(buttons.at(-1)).toBe("// Latest lock button");
  } finally {
    vi.unstubAllGlobals();
    vi.mocked(fs.access).mockRestore();
    await fs.rm(root, { recursive: true, force: true });
  }
});

it.skipIf(process.platform !== "darwin")("compiles the real macOS development input helper", { timeout: 140_000 }, async () => {
  const { execFile } = await vi.importActual<typeof import("node:child_process")>("node:child_process");
  const root = await fs.mkdtemp(join(tmpdir(), "joko-input-helper-"));
  development.appPath = fileURLToPath(new URL("../", import.meta.url));
  development.userData = root;
  development.compile.mockImplementation(promisify(execFile));
  try {
    const binary = await resolveDesktopRemoteDesktopInputBinary();
    await expect(fs.access(binary, fs.constants.X_OK)).resolves.toBeUndefined();
    await expect(resolveDesktopRemoteDesktopInputBinary(false)).resolves.toBe(binary);
  } finally {
    development.compile.mockReset();
    await fs.rm(root, { recursive: true, force: true });
  }
});
