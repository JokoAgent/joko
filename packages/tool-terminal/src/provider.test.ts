import { chmod, mkdtemp, mkdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, posix, win32 } from "node:path";
import { Terminal } from "@xterm/headless";
import { describe, expect, test, vi } from "vitest";
import { TERMINAL_UNICODE_CORPUS } from "./i18n/unicode.test-fixture.js";
import { TerminalProvider, TERMINAL_LIMITS, type TerminalPty, type TerminalPtyFactory, type TerminalRuntime } from "./provider.js";
import { TerminalError, type TerminalDescriptor, type TerminalReference, type TerminalScope, type TerminalShell } from "./types.js";
import { discoverTerminalShells, terminalEnvironment } from "./shells.js";

const shell: TerminalShell = { id: "test-shell", label: "Test shell", executable: process.execPath, args: [], isDefault: true };

const palette = { ansiRgb: [0x2e3436, 0xcc0000, 0x4e9a06, 0xc4a000, 0x3465a4, 0x75507b, 0x06989a, 0xd3d7cf, 0x555753, 0xef2929, 0x8ae234, 0xfce94f, 0x729fcf, 0xad7fa8, 0x34e2e2, 0xeeeeec], foregroundRgb: 0xffffff, backgroundRgb: 0, cursorRgb: 0xffffff };
let nextView = 0;
const appearance = () => ({ viewId: `view-${++nextView}`, viewRevision: 1, palette });

describe("TerminalProvider", () => {
  test.runIf(process.platform !== "win32").each(["zsh", "custom-shell"])("uses the exact login %s executable for auto while keeping explicit selection and restart", async (name) => {
    const directory = await mkdtemp(join(tmpdir(), "joko-terminal-shell-"));
    const workspaceRoot = await realpath(directory);
    const ptys: FakePty[] = [];
    const spawn = vi.fn<TerminalPtyFactory>(() => { const pty = new FakePty(); ptys.push(pty); return pty; });
    const pathDirectory = join(workspaceRoot, "path");
    const preferredDirectory = join(workspaceRoot, "custom shell");
    const preferred = join(preferredDirectory, name);
    const explicit = join(pathDirectory, "zsh");
    const environment = { PATH: pathDirectory, SHELL: preferred, PRIVATE_API_KEY: "not-for-terminal" };
    const provider = new TerminalProvider({ spawn, environment });
    const scope = { sessionId: "login-shell-task", targetId: "target", workspaceRoot, initialPalette: palette };
    try {
      await mkdir(pathDirectory);
      await mkdir(preferredDirectory);
      for (const executable of [preferred, explicit]) {
        await writeFile(executable, "#!/bin/sh\nexit 0\n");
        await chmod(executable, 0o755);
      }
      const shells = await provider.discoverShells();
      expect(shells.filter((candidate) => candidate.isDefault)).toEqual([
        expect.objectContaining({ executable: preferred, label: name })
      ]);
      expect(shells.find((candidate) => candidate.id === "zsh")?.executable).toBe(explicit);
      const automatic = await provider.create({ ...scope, id: "automatic" });
      expect(spawn).toHaveBeenLastCalledWith(preferred, [], expect.objectContaining({ cwd: workspaceRoot }), expect.any(AbortSignal));
      expect(spawn.mock.calls.at(-1)![2].env).not.toHaveProperty("PRIVATE_API_KEY");
      await provider.create({ ...scope, id: "explicit", shellId: "zsh" });
      expect(spawn).toHaveBeenLastCalledWith(explicit, [], expect.any(Object), expect.any(AbortSignal));
      environment.SHELL = explicit;
      ptys[0]!.exit(0);
      await provider.snapshot(ref(scope, automatic));
      await provider.restart(ref(scope, automatic));
      expect(spawn).toHaveBeenLastCalledWith(preferred, [], expect.any(Object), expect.any(AbortSignal));
    } finally {
      await provider.dispose();
      await rm(directory, { recursive: true, force: true });
    }
  });

  test.runIf(process.platform !== "win32")("falls back from unavailable login shells and reuses an already discovered executable", async () => {
    const directory = await mkdtemp(join(tmpdir(), "joko-terminal-shell-fallback-"));
    const root = await realpath(directory);
    try {
      const executable = join(root, "zsh");
      const unavailable = join(root, "not-executable");
      await writeFile(executable, "#!/bin/sh\nexit 0\n");
      await chmod(executable, 0o755);
      await writeFile(unavailable, "#!/bin/sh\nexit 0\n");
      await chmod(unavailable, 0o644);
      for (const preferred of [undefined, join(root, "missing"), root, unavailable, "zsh", "\0invalid"]) {
        const shells = await discoverTerminalShells({ PATH: root, SHELL: preferred });
        expect(shells.filter((candidate) => candidate.isDefault)).toEqual([
          expect.objectContaining({ id: "zsh", executable })
        ]);
      }
      const shells = await discoverTerminalShells({ PATH: root, SHELL: executable });
      expect(shells.filter((candidate) => candidate.executable === executable)).toHaveLength(1);
      expect(shells.find((candidate) => candidate.id === "zsh")?.isDefault).toBe(true);
      const alias = join(root, "login-alias");
      await symlink(executable, alias);
      const aliased = await discoverTerminalShells({ PATH: root, SHELL: alias });
      expect(aliased.find((candidate) => candidate.isDefault)?.executable).toBe(alias);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("offers verified Windows Store PowerShell execution aliases without changing the default shell and preserves SystemDrive", async () => {
    const localAppData = "C:\\Users\\fixture\\AppData\\Local";
    const alias = `${localAppData}\\Microsoft\\WindowsApps\\pwsh.exe`;
    const packageTarget = "C:\\Program Files\\WindowsApps\\Microsoft.PowerShell_7.5.0.0_x64__8wekyb3d8bbwe\\pwsh.exe";
    const winPowerShell = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
    const cmd = "C:\\Windows\\System32\\cmd.exe";
    const files = new Set([packageTarget, winPowerShell, cmd]);
    const links = new Map([[alias, packageTarget]]);

    const env = terminalEnvironment({
      Path: "C:\\Windows\\System32",
      SystemRoot: "C:\\Windows",
      systemdrive: "C:",
      LocalAppData: localAppData,
      ProgramData: "C:\\ProgramData",
      SECRET_API_KEY: "private"
    }, "win32");
    expect(env).toMatchObject({
      PATH: "C:\\Windows\\System32",
      SystemRoot: "C:\\Windows",
      SystemDrive: "C:",
      LOCALAPPDATA: localAppData,
      PROGRAMDATA: "C:\\ProgramData"
    });
    expect(env).not.toHaveProperty("SECRET_API_KEY");

    const shells = await discoverTerminalShells(
      {
        PATH: "",
        SystemRoot: "C:\\Windows",
        LOCALAPPDATA: localAppData
      },
      {
        platform: "win32",
        resolveRealpath: async (candidate) => {
          if (links.has(candidate)) throw Object.assign(new Error("UNKNOWN"), { code: "UNKNOWN" });
          if (!files.has(candidate)) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
          return candidate;
        },
        isRegularFile: async (candidate) => files.has(candidate),
        readSymbolicLink: async (candidate) => {
          const target = links.get(candidate);
          if (target === undefined) throw Object.assign(new Error("EINVAL"), { code: "EINVAL" });
          return target;
        }
      }
    );
    expect(shells).toEqual([
      { id: "pwsh", label: "PowerShell", executable: alias, args: ["-NoLogo"], isDefault: false },
      { id: "powershell", label: "Windows PowerShell", executable: winPowerShell, args: ["-NoLogo"], isDefault: true },
      { id: "cmd", label: "Command Prompt", executable: cmd, args: ["/d"], isDefault: false }
    ]);
  });

  test.each([
    ["ProgramFiles(x86)", "C:\\Program Files (x86)\\Git\\bin\\bash.exe"],
    ["LocalAppData Programs", "C:\\Users\\fixture\\AppData\\Local\\Programs\\Git\\bin\\bash.exe"],
    ["LocalAppData Git", "C:\\Users\\fixture\\AppData\\Local\\Git\\bin\\bash.exe"]
  ])("discovers Git Bash from %s without git.exe on PATH", async (_label, bashPath) => {
    const files = new Set([bashPath]);
    const shells = await discoverTerminalShells(
      {
        PATH: "",
        "ProgramFiles(x86)": "C:\\Program Files (x86)",
        LOCALAPPDATA: "C:\\Users\\fixture\\AppData\\Local"
      },
      {
        platform: "win32",
        resolveRealpath: async (candidate) => {
          if (!files.has(candidate)) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
          return candidate;
        },
        isRegularFile: async (candidate) => files.has(candidate)
      }
    );
    expect(shells).toEqual([
      { id: "gitbash", label: "Git Bash", executable: bashPath, args: ["--login", "-i"], isDefault: true }
    ]);
  });

  test.each([
    ["cmd\\git.exe", "usr\\bin\\bash.exe"],
    ["git-bash.exe", "bin\\bash.exe"],
    ["git-bash.exe", "usr\\bin\\bash.exe"],
    ["MINGW64\\bin\\git.exe", "bin\\bash.exe"],
    ["clangarm64\\bin\\git.exe", "usr\\bin\\bash.exe"],
    ["ucrt64\\bin\\git.exe", "usr\\bin\\bash.exe"],
    ["usr\\bin\\git.exe", "bin\\bash.exe"]
  ])("finds the interactive Git Bash after a partial PATH install via %s and %s", async (marker, shell) => {
    const root = "D:\\Portable Git", git = win32.join(root, marker), bash = win32.join(root, shell);
    const files = new Set(["C:\\Partial\\cmd\\git.exe", git, bash, "C:\\Program Files\\Git\\bin\\bash.exe"]);
    const resolveRealpath = vi.fn(async (path: string) => {
      if (!files.has(path)) throw new Error("Missing");
      return path;
    });
    const shells = await discoverTerminalShells({
      Path: ['"\\\\host\\share"', "//host/share", "relative", "\\drive-relative", "C:\\Partial\\cmd",
        "c:\\PARTIAL\\cmd", '  "' + win32.dirname(git) + '"  '].join(";"), ProgramFiles: "C:\\Program Files"
    }, { platform: "win32", resolveRealpath, isRegularFile: async path => files.has(path) });
    expect(shells).toEqual([{ id: "gitbash", label: "Git Bash", executable: bash, args: ["--login", "-i"], isDefault: true }]);
    const paths = resolveRealpath.mock.calls.map(([path]) => path.toLowerCase());
    expect(paths.filter(path => path === "c:\\partial\\cmd\\git.exe")).toHaveLength(1);
    expect(paths.every(path => /^[a-z]:\\/u.test(path))).toBe(true);
  });

  test("prefers the first usable Git Bash directory and never starts the graphical launcher or a standalone bash.exe", async () => {
    const files = new Set(["D:\\old\\bash.exe", "D:\\old\\git-bash.exe", "D:\\primary\\git-bash.exe", "D:\\primary\\usr\\bin\\bash.exe",
      "D:\\later\\bin\\git.exe", "D:\\later\\bin\\bash.exe"]);
    const shells = await discoverTerminalShells({ PATH: "D:\\old;D:\\primary;D:\\later\\bin" },
      { platform: "win32", resolveRealpath: async file => file, isRegularFile: async path => files.has(path) });
    expect(shells.map(shell => shell.executable)).toEqual(["D:\\primary\\usr\\bin\\bash.exe"]);
  });

  test("uses one remote runtime for POSIX shell discovery, canonical cwd and spawn without touching local facilities", async () => {
    const fixture = remoteSetup();
    try {
      const { provider, runtime, resolveRuntime, scope } = fixture;
      expect(await provider.discoverShells(scope)).toEqual([remoteShell]);
      resolveRuntime.mockClear(); runtime.discoverShells.mockClear();
      const request = { ...scope, id: "remote", cwd: "child/../child", cols: 91, rows: 27 };
      const [created, duplicate] = await Promise.all([provider.create(request), provider.create(request)]);
      expect(created).toEqual(duplicate);
      expect(created).toMatchObject({ cwd: "/srv/project/child", shellId: remoteShell.id, exitConfirmed: false });
      expect(created).not.toHaveProperty("pid");
      expect(resolveRuntime).toHaveBeenCalledExactlyOnceWith({ sessionId: scope.sessionId, targetId: scope.targetId, workspaceRoot: scope.workspaceRoot, remoteWorkspace: scope.remoteWorkspace }, expect.any(AbortSignal));
      expect(runtime.discoverShells).toHaveBeenCalledOnce();
      expect(runtime.canonicalDirectory).toHaveBeenCalledExactlyOnceWith("/srv/project", "child/../child");
      expect(runtime.spawn).toHaveBeenCalledExactlyOnceWith(remoteShell, { cwd: "/srv/project/child", cols: 91, rows: 27 }, expect.any(AbortSignal));
      const otherRemote = { ...scope.remoteWorkspace, hostId: "another-host" };
      await expect(provider.input({ ...ref(scope, created), remoteWorkspace: otherRemote, data: "do not send" }))
        .rejects.toMatchObject({ code: "TERMINAL_SCOPE_MISMATCH" });
      await expect(provider.create({ ...request, remoteWorkspace: otherRemote })).rejects.toMatchObject({ code: "TERMINAL_SCOPE_MISMATCH" });
      expect(provider.list({ ...scope, remoteWorkspace: otherRemote })).toEqual([]);
      await expect(provider.discoverShells({ ...scope, workspaceRoot: "C:\\local\\workspace" })).rejects.toMatchObject({ code: "WORKSPACE_PATH_DENIED" });
      expect(fixture.localSpawn).not.toHaveBeenCalled();
      expect(fixture.localShells).not.toHaveBeenCalled();
    } finally { await fixture.provider.dispose(); }
  });

  test("rejects unavailable remote runtimes without selecting a local shell or spawning a local process", async () => {
    const fixture = remoteSetup(false);
    try {
      await expect(fixture.provider.discoverShells(fixture.scope)).rejects.toMatchObject({ code: "RUNTIME_UNAVAILABLE" });
      await expect(fixture.provider.create({ ...fixture.scope, id: "unavailable" })).rejects.toMatchObject({ code: "RUNTIME_UNAVAILABLE" });
      expect(fixture.provider.hasActiveTerminals()).toBe(false);
      expect(fixture.localSpawn).not.toHaveBeenCalled();
      expect(fixture.localShells).not.toHaveBeenCalled();
    } finally { await fixture.provider.dispose(); }
  });

  test("falls back to the runtime default when a saved creation shell disappears", async () => {
    const fixture = remoteSetup();
    try {
      const created = await fixture.provider.create({
        ...fixture.scope,
        id: "stale-shell-preference",
        shellId: "removed-shell",
        fallbackToDefaultShell: true
      });
      expect(created).toMatchObject({ shellId: remoteShell.id, shellLabel: remoteShell.label });
      expect(fixture.runtime.spawn).toHaveBeenCalledExactlyOnceWith(
        remoteShell,
        { cwd: fixture.scope.workspaceRoot, cols: 80, rows: 24 },
        expect.any(AbortSignal)
      );
    } finally { await fixture.provider.dispose(); }
  });

  test("re-resolves a remote runtime after confirmed exit and keeps the checkpoint without replaying input", async () => {
    const fixture = remoteSetup();
    try {
      const created = await fixture.provider.create({ ...fixture.scope, id: "remote-restart", cwd: "child" });
      const previous = ref(fixture.scope, created);
      await fixture.provider.input({ ...previous, data: "first command\r" });
      fixture.ptys[0]!.output("remote checkpoint\r\n");
      fixture.ptys[0]!.exit(0);
      expect((await fixture.provider.snapshot(previous)).terminal).toMatchObject({ status: "exited", exitConfirmed: true });
      const replacementPty = new FakePty();
      const replacementRuntime = {
        discoverShells: vi.fn(async () => [{ ...remoteShell, executable: "/usr/bin/bash" }]),
        canonicalDirectory: vi.fn(async () => "/srv/project/child"),
        spawn: vi.fn<TerminalRuntime["spawn"]>(() => replacementPty)
      } satisfies TerminalRuntime;
      fixture.resolveRuntime.mockResolvedValueOnce(replacementRuntime);
      const restarted = await fixture.provider.restart(previous);
      expect(fixture.resolveRuntime).toHaveBeenCalledTimes(2);
      expect(replacementRuntime.discoverShells).toHaveBeenCalledOnce();
      expect(replacementRuntime.canonicalDirectory).toHaveBeenCalledExactlyOnceWith("/srv/project", "child");
      expect(replacementRuntime.spawn.mock.calls[0]?.[0]).toMatchObject({ executable: "/usr/bin/bash" });
      expect((await fixture.provider.snapshot(ref(fixture.scope, restarted))).serialized).toContain("remote checkpoint");
      expect(replacementPty.writes).toEqual([]);
      expect(restarted).toMatchObject({ status: "running", exitConfirmed: false });
      replacementPty.exit(0);
      await fixture.provider.snapshot(ref(fixture.scope, restarted));
      replacementRuntime.discoverShells.mockResolvedValueOnce([]);
      fixture.resolveRuntime.mockResolvedValueOnce(replacementRuntime);
      await expect(fixture.provider.restart(ref(fixture.scope, restarted))).rejects.toMatchObject({ code: "SHELL_UNAVAILABLE" });
      expect(replacementRuntime.spawn).toHaveBeenCalledOnce();
    } finally { await fixture.provider.dispose(); }
  });

  test.each([true, false])("preserves scope ownership until a cancelled remote spawn confirms cleanup: %s", async (confirmed) => {
    const fixture = remoteSetup();
    try {
      let complete!: (pty: TerminalPty) => void;
      fixture.runtime.spawn.mockImplementationOnce(() => new Promise((done) => { complete = done; }));
      const pending = fixture.provider.create({ ...fixture.scope, id: "remote-cancel" });
      const expectation = expect(pending).rejects.toMatchObject({ code: confirmed ? "ABORTED" : "CLEANUP_UNKNOWN", stateMayHaveChanged: !confirmed });
      await vi.waitFor(() => expect(complete).toBeTypeOf("function"));
      const closing = fixture.provider.closeSession(fixture.scope.sessionId);
      const closingExpectation = confirmed ? closing : expect(closing).rejects.toMatchObject({ code: "CLEANUP_UNKNOWN" });
      expect(fixture.provider.hasActiveTerminals()).toBe(true);
      expect(fixture.provider.hasActiveTerminals(fixture.scope.sessionId)).toBe(true);
      expect(fixture.provider.hasActiveTerminals("unrelated")).toBe(false);
      const late = new FakePty();
      late.kill = () => {
        late.killCalls += 1;
        for (const listener of late.exitListeners) listener({ exitCode: 0, processExitConfirmed: confirmed, ...(confirmed ? {} : { failureCode: "REMOTE_DISCONNECTED" }) });
      };
      complete(late);
      await expectation;
      await closingExpectation;
      expect(late.killCalls).toBe(1);
      expect(fixture.provider.hasActiveTerminals()).toBe(!confirmed);
      expect(fixture.provider.hasActiveTerminals(fixture.scope.sessionId)).toBe(!confirmed);
      if (!confirmed) await expect(fixture.provider.create({ ...fixture.scope, id: "remote-cancel" })).rejects.toMatchObject({ code: "CLEANUP_UNKNOWN" });
    } finally {
      if (confirmed) await fixture.provider.dispose();
      else await expect(fixture.provider.dispose()).rejects.toMatchObject({ code: "CLEANUP_UNKNOWN" });
    }
  });

  test("publishes delayed exit confirmation after a failed remote stream and refuses restart until then", async () => {
    const fixture = remoteSetup();
    try {
      const created = await fixture.provider.create({ ...fixture.scope, id: "remote-exit" });
      const reference = ref(fixture.scope, created);
      const pty = fixture.ptys[0]!;
      for (const listener of pty.exitListeners) listener({ exitCode: -1, failureCode: "REMOTE_DISCONNECTED", processExitConfirmed: false });
      const failed = await fixture.provider.snapshot(reference);
      expect(failed.terminal).toMatchObject({ status: "failed", exitConfirmed: false, failureCode: "REMOTE_DISCONNECTED" });
      const stream = fixture.provider.stream({ ...reference, appearance: appearance() });
      expect((await stream.next()).value).toMatchObject({ kind: "reset", terminal: { exitConfirmed: false } });
      const lateState = stream.next();
      const settled = vi.fn();
      void lateState.then(settled, settled);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(settled).not.toHaveBeenCalled();
      await expect(fixture.provider.restart(reference)).rejects.toMatchObject({ code: "CLEANUP_UNKNOWN" });
      expect(fixture.resolveRuntime).toHaveBeenCalledOnce();
      for (const listener of pty.exitListeners) listener({ exitCode: 0, processExitConfirmed: true });
      const confirmed = await fixture.provider.snapshot(reference);
      expect(confirmed.terminal).toMatchObject({ status: "failed", exitConfirmed: true, failureCode: "REMOTE_DISCONNECTED" });
      expect(confirmed.sequence).toBeGreaterThan(failed.sequence);
      expect((await lateState).value).toMatchObject({ kind: "state", terminal: { status: "failed", exitConfirmed: true } });
      expect(await stream.next()).toMatchObject({ done: true });
      const restarted = await fixture.provider.restart(reference);
      expect(restarted.exitConfirmed).toBe(false);
      expect(fixture.resolveRuntime).toHaveBeenCalledTimes(2);
      await fixture.provider.kill(ref(fixture.scope, restarted));
      expect((await fixture.provider.snapshot(ref(fixture.scope, restarted))).terminal).toMatchObject({ status: "closed", exitConfirmed: true });
    } finally { await fixture.provider.dispose(); }
  });

  test("creates once for an exact request, isolates task ownership and does not inherit service credentials", async () => {
    const fixture = await setup({ environment: {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
      JOKO_SERVICE_TOKEN: "service-secret", ANTHROPIC_API_KEY: "provider-secret", HTTP_PROXY: "http://secret:password@example.test",
      NODE_OPTIONS: "--inspect", SSH_AUTH_SOCK: "private-agent", TERM_PROGRAM: "other-terminal", LANG: "en_US.UTF-8"
    } });
    try {
      const request = { ...fixture.scope, id: "one" };
      const [one, duplicate] = await Promise.all([fixture.provider.create(request), fixture.provider.create(request)]);
      expect(duplicate).toEqual(one);
      expect(fixture.spawn).toHaveBeenCalledOnce();
      const environment = fixture.spawn.mock.calls[0]![2].env!;
      expect(environment).toMatchObject({ TERM: "xterm-256color", LANG: "en_US.UTF-8" });
      expect(Object.values(environment)).not.toContain("service-secret");
      expect(environment).not.toHaveProperty("ANTHROPIC_API_KEY");
      expect(environment).not.toHaveProperty("HTTP_PROXY");
      expect(environment).not.toHaveProperty("NODE_OPTIONS");
      expect(environment).not.toHaveProperty("SSH_AUTH_SOCK");
      expect(environment).not.toHaveProperty("TERM_PROGRAM");
      await expect(fixture.provider.create({ ...request, cols: 90 })).rejects.toMatchObject({ code: "TERMINAL_CONFLICT" });
      const reference = ref(fixture.scope, one);
      await expect(fixture.provider.input({ ...reference, sessionId: "other-task", data: "secret" })).rejects.toMatchObject({ code: "TERMINAL_SCOPE_MISMATCH" });
      expect(fixture.provider.list({ ...fixture.scope, sessionId: "other-task" })).toEqual([]);
      await fixture.provider.create({ ...fixture.scope, id: "two" });
      expect(fixture.provider.list(fixture.scope)).toHaveLength(2);
      expect(fixture.provider.hasActiveTerminals()).toBe(true);
      await fixture.provider.closeSession(fixture.scope.sessionId);
      expect(fixture.provider.list(fixture.scope)).toEqual([]);
      expect(fixture.ptys.every((pty) => pty.killCalls === 1)).toBe(true);
      expect(fixture.provider.hasActiveTerminals()).toBe(false);
    } finally { await fixture.dispose(); }
  });

  test("preserves ANSI screen, colors, alternate buffer and split unicode across reconnect checkpoints", async () => {
    const fixture = await setup();
    const restored = new Terminal({ cols: 40, rows: 10, allowProposedApi: true, logLevel: "off" });
    try {
      const descriptor = await fixture.provider.create({ ...fixture.scope, id: "ansi", cols: 40, rows: 10 });
      const reference = ref(fixture.scope, descriptor);
      const pty = fixture.ptys[0]!;
      pty.output("normal\r\n\x1b[31");
      const incomplete = await fixture.provider.snapshot(reference);
      expect(incomplete.serialized).not.toContain("\x1b[31");
      pty.output(TERMINAL_UNICODE_CORPUS.splitHead);
      pty.output(TERMINAL_UNICODE_CORPUS.splitTail);
      const snapshot = await fixture.provider.snapshot(reference);
      await parsed(restored, snapshot.serialized);
      expect(restored.buffer.active.type).toBe("alternate");
      expect(restored.buffer.active.getLine(1)!.translateToString(true)).toBe(TERMINAL_UNICODE_CORPUS.renderedLine);
      expect(restored.buffer.active.getLine(1)!.getCell(3)!.getFgColor()).toBe(0x010203);
      expect(restored.buffer.active.cursorX).toBe(6);
      await parsed(restored, "\x1b[?1049l");
      expect(restored.buffer.active.getLine(0)!.translateToString(true)).toBe("normal");
      expect(restored.buffer.active.getLine(1)!.getCell(0)!.getFgColor()).toBe(1);
    } finally { restored.dispose(); await fixture.dispose(); }
  });

  test("restores OSC 8 targets across wrapped history, alternate screen and the next PTY output", async () => {
    const fixture = await setup();
    const options = { cols: 12, rows: 4, scrollback: 5000, allowProposedApi: true, logLevel: "off" as const };
    const restored = new Terminal(options);
    const docs = "https://example.test/docs?q=one;two";
    const help = "http://example.test/help";
    const text = "Docs abcdef你 and more";
    const open = (uri: string) => `\x1b]8;;${uri}\x1b\\`;
    const close = "\x1b]8;;\x1b\\";
    const links = (restored as unknown as { _core: { _oscLinkService: {
      getLinkData(id: number): { uri: string } | undefined;
    } } })._core._oscLinkService;
    const linkedText = (buffer: Terminal["buffer"]["active"], uri: string) => {
      let value = "";
      for (let row = 0; row < buffer.length; row++) {
        const line = buffer.getLine(row)!;
        for (let column = 0; column < line.length; column++) {
          const cell = line.getCell(column) as ReturnType<typeof buffer.getNullCell> & {
            hasExtendedAttrs(): number; extended?: { urlId: number };
          };
          const id = cell.hasExtendedAttrs() ? cell.extended?.urlId ?? 0 : 0;
          if (cell.getWidth() > 0 && links.getLinkData(id)?.uri === uri) value += cell.getChars();
        }
      }
      return value;
    };
    try {
      const descriptor = await fixture.provider.create({ ...fixture.scope, id: "linked-history", cols: options.cols, rows: options.rows });
      const reference = ref(fixture.scope, descriptor), pty = fixture.ptys[0]!;
      pty.output(open(docs) + text + close + " plain\r\n1\r\n2\r\n3\r\n4\r\n5");
      pty.output("\x1b[?1049h\x1b[H" + open(help) + "Help");
      const stream = fixture.provider.stream({ ...reference, appearance: appearance() });
      try {
        const checkpoint = (await stream.next()).value;
        if (!checkpoint || checkpoint.kind !== "reset") throw new Error("The reopened view did not receive a RESET checkpoint.");
        await parsed(restored, checkpoint.serialized);
        expect(restored.buffer.active.type).toBe("alternate");
        expect(restored.buffer.normal.baseY).toBeGreaterThan(0);
        expect(restored.buffer.normal.getLine(1)?.isWrapped).toBe(true);
        expect(linkedText(restored.buffer.normal, docs)).toBe(text);
        expect(linkedText(restored.buffer.alternate, help)).toBe("Help");

        pty.output(" desk" + close + " text");
        const delta = (await stream.next()).value;
        if (!delta || delta.kind !== "output") throw new Error("The reopened view did not receive the next PTY output.");
        await parsed(restored, delta.data);
        expect(linkedText(restored.buffer.alternate, help)).toBe("Help desk");
        expect(linkedText(restored.buffer.normal, docs)).toBe(text);
        expect(pty.killCalls).toBe(0);
      } finally { await stream.return!(); }
    } finally { restored.dispose(); await fixture.dispose(); }
  });

  test.each([undefined, 0])("keeps the normal scrolling margins across RESET for cursor %s", async afterSequence => {
    const fixture = await setup({ maximumOutputFrames: 2 });
    const options = { cols: 20, rows: 6, allowProposedApi: true, logLevel: "off" as const };
    const restored = new Terminal(options), current = new Terminal(options);
    const visibleRows = (terminal: Terminal) => Array.from({ length: 5 }, (_, index) =>
      terminal.buffer.normal.getLine(terminal.buffer.normal.baseY + index)!.translateToString(true));
    try {
      const descriptor = await fixture.provider.create({ ...fixture.scope, id: "scroll-region", cols: options.cols, rows: options.rows });
      const reference = ref(fixture.scope, descriptor), pty = fixture.ptys[0]!;
      pty.output("\x1b[2;");
      pty.output("4r\x1b[1;1HA\x1b[2;1HB\x1b[3;1HC\x1b[4;1HD");
      pty.output("\x1b[5;1HE");
      const stream = fixture.provider.stream({ ...reference, appearance: appearance(), ...(afterSequence === undefined ? {} : { afterSequence }) });
      try {
        const checkpoint = (await stream.next()).value;
        if (!checkpoint || checkpoint.kind !== "reset") throw new Error("The view did not receive a RESET checkpoint.");
        await parsed(restored, checkpoint.serialized);
        expect(visibleRows(restored)).toEqual(["A", "B", "C", "D", "E"]);
        expect([restored.buffer.normal.cursorX, restored.buffer.normal.cursorY]).toEqual([1, 4]);
        pty.output("\x1b[4;1H\x1bDZ");
        const delta = (await stream.next()).value;
        if (!delta || delta.kind !== "output") throw new Error("The view did not receive the next PTY output.");
        expect(delta.generation).toBe(descriptor.generation);
        await parsed(restored, delta.data);
        await parsed(current, (await fixture.provider.snapshot(reference)).serialized);
        expect(visibleRows(current)).toEqual(["A", "C", "D", "Z", "E"]);
        expect(visibleRows(restored)).toEqual(visibleRows(current));
        expect(pty.writes).toEqual([]);
        expect(pty.killCalls).toBe(0);
      } finally { await stream.return!(); }
    } finally { current.dispose(); restored.dispose(); await fixture.dispose(); }
  });

  test("retains five thousand history lines across reattachment while evicting older output", async () => {
    const fixture = await setup();
    const restored = new Terminal({ cols: 40, rows: 10, scrollback: 5_000, allowProposedApi: true, logLevel: "off" });
    try {
      const descriptor = await fixture.provider.create({ ...fixture.scope, id: "history", cols: 40, rows: 10 });
      const reference = ref(fixture.scope, descriptor);
      const lines = (start: number, count: number) => Array.from({ length: count }, (_, offset) => `history-${String(start + offset).padStart(4, "0")}\r\n`).join("");
      fixture.ptys[0]!.output(lines(0, 4_500));
      await fixture.provider.snapshot(reference);
      const stream = fixture.provider.stream({ ...reference, appearance: appearance() });
      const checkpoint = (await stream.next()).value;
      if (checkpoint === undefined || checkpoint.kind !== "reset") throw new Error("Reattachment did not provide a terminal checkpoint.");
      await parsed(restored, checkpoint.serialized);
      const history = () => Array.from({ length: restored.buffer.normal.length }, (_, index) => restored.buffer.normal.getLine(index)!.translateToString(true));
      expect(history()).toContain("history-0000");
      expect(history()).toContain("history-4499");
      await stream.return!();
      expect(fixture.ptys[0]!.killCalls).toBe(0);
      fixture.ptys[0]!.output(lines(4_500, 1_000));
      restored.reset();
      await parsed(restored, (await fixture.provider.snapshot(reference)).serialized);
      expect(history()).not.toContain("history-0000");
      expect(history()).toContain("history-1000");
      expect(history()).toContain("history-5499");
      expect(restored.buffer.normal.baseY).toBe(5_000);
    } finally { restored.dispose(); await fixture.dispose(); }
  });

  test("resets an expired output cursor and disconnects a stream without closing its process", async () => {
    const fixture = await setup({ maximumOutputFrames: 2 });
    try {
      const descriptor = await fixture.provider.create({ ...fixture.scope, id: "stream" });
      const reference = ref(fixture.scope, descriptor);
      for (const text of ["one", "two", "three", "four"]) {
        fixture.ptys[0]!.output(text);
        await fixture.provider.snapshot(reference);
      }
      const stream = fixture.provider.stream({ ...reference, appearance: appearance(), afterSequence: 0 });
      const initial = await stream.next();
      expect(initial.value).toMatchObject({ kind: "reset", terminal: descriptor });
      expect(initial.value && "serialized" in initial.value ? initial.value.serialized : "").toContain("onetwothreefour");
      const waiting = stream.next();
      await stream.return!();
      expect(await waiting).toMatchObject({ done: true });
      expect(fixture.ptys[0]!.killCalls).toBe(0);
      await fixture.provider.input({ ...reference, data: "continue\r" });
      expect(fixture.ptys[0]!.writes).toEqual(["continue\r"]);
      await expect(fixture.provider.stream({ ...reference, appearance: appearance(), afterSequence: 9999 }).next()).rejects.toMatchObject({ code: "CURSOR_INVALID" });
    } finally { await fixture.dispose(); }
  });

  test("retains natural exit, restarts the original shell and fences late data/exit/input from the previous PTY", async () => {
    const fixture = await setup();
    try {
      const original = await fixture.provider.create({ ...fixture.scope, id: "restart", cols: 80, rows: 24 });
      const reference = ref(fixture.scope, original);
      const cancelled = new AbortController();
      fixture.ptys[0]!.output("pending");
      const resizing = fixture.provider.resize({ ...reference, cols: 90, rows: 25 }, cancelled.signal);
      cancelled.abort();
      await expect(resizing).rejects.toMatchObject({ name: "AbortError" });
      expect(fixture.ptys[0]!.sizes).toEqual([]);
      await fixture.provider.resize({ ...reference, cols: 100, rows: 30 });
      const old = fixture.ptys[0]!;
      const lateData = [...old.dataListeners][0]!;
      const lateExit = [...old.exitListeners][0]!;
      old.output("old output");
      old.exit(7);
      const exited = await fixture.provider.snapshot(reference);
      expect(exited.terminal).toMatchObject({ status: "exited", exitCode: 7, cols: 100, rows: 30 });
      fixture.shells.mockResolvedValue([{ ...shell, id: "replacement-default" }]);
      const restarted = await fixture.provider.restart(reference);
      expect(restarted.generation).toBeGreaterThan(original.generation);
      expect(restarted).toMatchObject({ id: "restart", status: "running", shellId: shell.id, cols: 100, rows: 30, cwd: original.cwd });
      expect(fixture.shells).toHaveBeenCalledOnce();
      lateData("late data");
      lateExit({ exitCode: 88 });
      const current = ref(fixture.scope, restarted);
      fixture.ptys[1]!.output("new output");
      const restartedScreen = (await fixture.provider.snapshot(current)).serialized;
      expect(restartedScreen).toContain("old outputnew output");
      expect(restartedScreen).not.toContain("late");
      await expect(fixture.provider.input({ ...reference, data: "stale\r" })).rejects.toMatchObject({ code: "GENERATION_MISMATCH" });
      await expect(fixture.provider.snapshot(reference)).rejects.toMatchObject({ code: "GENERATION_MISMATCH" });
      await fixture.provider.kill(current);
      expect((await fixture.provider.snapshot(current)).terminal.status).toBe("closed");
      await fixture.provider.close(current);
      await fixture.provider.close(current);
      expect(fixture.provider.list(fixture.scope)).toEqual([]);
    } finally { await fixture.dispose(); }
  });

  test("rejects oversized paste without executing a prefix and terminates oversized control output", async () => {
    const fixture = await setup();
    try {
      const descriptor = await fixture.provider.create({ ...fixture.scope, id: "bounded" });
      const reference = ref(fixture.scope, descriptor);
      await expect(fixture.provider.input({ ...reference, data: TERMINAL_UNICODE_CORPUS.wideCharacter.repeat(TERMINAL_LIMITS.maximumInputBytes) })).rejects.toMatchObject({ code: "INPUT_LIMIT" });
      expect(fixture.ptys[0]!.writes).toEqual([]);
      await expect(fixture.provider.resize({ ...reference, cols: 0, rows: 20 })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
      fixture.ptys[0]!.output("\x1b]2;" + "a".repeat(70 * 1024));
      expect((await fixture.provider.snapshot(reference)).terminal).toMatchObject({ status: "failed", failureCode: "OUTPUT_LIMIT" });
      expect(fixture.ptys[0]!.killCalls).toBe(1);
    } finally { await fixture.dispose(); }
  });

  test("answers native device queries once while no client stream is connected", async () => {
    const fixture = await setup();
    try {
      const descriptor = await fixture.provider.create({ ...fixture.scope, id: "device-query" });
      const reference = ref(fixture.scope, descriptor);
      fixture.ptys[0]!.output("\x1b[3;5H\x1b[6n\x1b[c\x1b[?6n");
      await fixture.provider.snapshot(reference);
      expect(fixture.ptys[0]!.writes).toEqual(["\x1b[3;5R", "\x1b[?1;2c", "\x1b[?3;5R"]);
      const one = fixture.provider.stream({ ...reference, appearance: appearance() });
      const two = fixture.provider.stream({ ...reference, appearance: appearance() });
      await one.next(); await two.next();
      expect(fixture.ptys[0]!.writes).toHaveLength(3);
      await one.return!(); await two.return!();
    } finally { await fixture.dispose(); }
  });

  test("keeps mixed OSC settings in their original VT order while omitting display-side protocol queries", async () => {
    const fixture = await setup();
    try {
      const descriptor = await fixture.provider.create({ ...fixture.scope, id: "palette" });
      const reference = ref(fixture.scope, descriptor);
      fixture.ptys[0]!.output("\x1b]4;1;#ff0000;1;?\x07red\x1b]4;1;#0000ff\x07blue\x1b]10;?;#010203\x1b\\\x1b[6n\x1bP$qm\x1b\\");
      await fixture.provider.snapshot(reference);
      const stream = fixture.provider.stream({ ...reference, appearance: appearance(), afterSequence: 1 });
      expect((await stream.next()).value).toMatchObject({
        kind: "output", data: "\x1b]4;1;#ff0000\x07red\x1b]4;1;#0000ff\x07blue\x1b]10;;#010203\x1b\\"
      });
      expect(fixture.ptys[0]!.writes).toHaveLength(4);
      expect(fixture.ptys[0]!.writes[0]).toBe("\x1b]4;1;rgb:ffff/0000/0000\x1b\\");
      await stream.return!();
      fixture.ptys[0]!.exit(0);
      await fixture.provider.snapshot(reference);
      const restarted = await fixture.provider.restart(reference);
      fixture.ptys[1]!.output("\x1b]4;1;?\x07");
      await fixture.provider.snapshot(ref(fixture.scope, restarted));
      expect(fixture.ptys[1]!.writes).toEqual(["\x1b]4;1;rgb:0000/0000/ffff\x1b\\"]);
    } finally { await fixture.dispose(); }
  });

  test("shutdown releases pending output and observers without leaving a live process", async () => {
    const fixture = await setup();
    try {
      const descriptor = await fixture.provider.create({ ...fixture.scope, id: "shutdown" });
      const reference = ref(fixture.scope, descriptor);
      const stream = fixture.provider.stream({ ...reference, appearance: appearance() });
      await stream.next();
      const waiting = stream.next();
      const stoppedStream = expect(waiting).rejects.toMatchObject({ code: "PROVIDER_CLOSED" });
      fixture.ptys[0]!.output("pending output");
      const snapshot = fixture.provider.snapshot(reference);
      const stoppedSnapshot = expect(snapshot).rejects.toMatchObject({ code: "GENERATION_MISMATCH" });
      await fixture.provider.dispose();
      await stoppedStream;
      await stoppedSnapshot;
      expect(fixture.ptys[0]!.killCalls).toBe(1);
      expect(fixture.ptys[0]!.dataListeners.size).toBe(0);
      expect(fixture.ptys[0]!.exitListeners.size).toBe(0);
      expect(fixture.provider.hasActiveTerminals()).toBe(false);
    } finally { await fixture.dispose(); }
  });

  test("completes a string terminated by a new escape without leaving checkpoint parser state pending", async () => {
    const fixture = await setup();
    const restored = new Terminal({ cols: 80, rows: 24, allowProposedApi: true, logLevel: "off" });
    try {
      const descriptor = await fixture.provider.create({ ...fixture.scope, id: "escape" });
      const reference = ref(fixture.scope, descriptor);
      fixture.ptys[0]!.output("\x1b]2;title\x1b");
      await fixture.provider.snapshot(reference);
      fixture.ptys[0]!.output("[6n\x1b[31mred\x1bP$qm\x1b[32mgreen");
      const checkpoint = await fixture.provider.snapshot(reference);
      const stream = fixture.provider.stream({ ...reference, appearance: appearance(), afterSequence: 1 });
      const frame = (await stream.next()).value;
      expect(frame).toMatchObject({ kind: "output" });
      await parsed(restored, frame?.kind === "output" ? frame.data : "");
      expect(restored.buffer.active.getLine(0)!.translateToString(true)).toBe("redgreen");
      await stream.return!();
      restored.reset();
      await parsed(restored, checkpoint.serialized);
      expect(restored.buffer.active.getLine(0)!.translateToString(true)).toBe("redgreen");
      expect(restored.buffer.active.getLine(0)!.getCell(0)!.getFgColor()).toBe(1);
      expect(restored.buffer.active.getLine(0)!.getCell(3)!.getFgColor()).toBe(2);
      expect(fixture.ptys[0]!.writes).toHaveLength(2);
    } finally { restored.dispose(); await fixture.dispose(); }
  });

  test("rejects escaped/linked cwd and fences a pending creation after its task is closed", async () => {
    const fixture = await setup();
    const outside = await mkdtemp(join(tmpdir(), "joko-terminal-outside-"));
    try {
      await symlink(outside, join(fixture.scope.workspaceRoot, "outside"), "junction");
      await expect(fixture.provider.create({ ...fixture.scope, id: "escape", cwd: "../" })).rejects.toMatchObject({ code: "WORKSPACE_PATH_DENIED" });
      await expect(fixture.provider.create({ ...fixture.scope, id: "link", cwd: "outside" })).rejects.toMatchObject({ code: "WORKSPACE_PATH_DENIED" });
      await expect(fixture.provider.create({ ...fixture.scope, id: "shell", shellId: "unavailable" })).rejects.toMatchObject({ code: "SHELL_UNAVAILABLE" });
      let resolveShells!: (shells: readonly TerminalShell[]) => void;
      fixture.shells.mockImplementation(() => new Promise((done) => { resolveShells = done; }));
      const creation = fixture.provider.create({ ...fixture.scope, id: "late" });
      const rejected = expect(creation).rejects.toBeDefined();
      await vi.waitFor(() => expect(resolveShells).toBeTypeOf("function"));
      expect(fixture.provider.hasActiveTerminals()).toBe(true);
      await fixture.provider.closeSession(fixture.scope.sessionId);
      resolveShells([shell]);
      await rejected;
      expect(fixture.spawn).not.toHaveBeenCalled();
      expect(fixture.provider.hasActiveTerminals()).toBe(false);
    } finally { await fixture.dispose(); await rm(outside, { recursive: true, force: true }); }
  });

  test("serializes focused view defaults with queries, retires leases, rejects stale claims and preserves restart colors", async () => {
    const fixture = await setup();
    try {
      const descriptor = await fixture.provider.create({ ...fixture.scope, id: "views" });
      const reference = ref(fixture.scope, descriptor);
      const first = appearance();
      const second = { ...appearance(), palette: { ...palette, foregroundRgb: 0x010203 } };
      const one = fixture.provider.stream({ ...reference, appearance: first });
      const initial = (await one.next()).value!;
      const two = fixture.provider.stream({ ...reference, appearance: second, afterSequence: initial.sequence });
      expect((await two.next()).value).toMatchObject({ kind: "state", appearanceRevision: initial.appearanceRevision });
      const claim = { ...reference, appearance: { ...second, viewRevision: 2 }, claimFocus: true, expectedAppearanceRevision: initial.appearanceRevision };
      const accepted = await fixture.provider.updateAppearance(claim);
      expect(accepted).toMatchObject({ accepted: true, ownsDefaults: true });
      const firstClaim = { ...reference, appearance: { ...first, viewRevision: 2 }, claimFocus: true, expectedAppearanceRevision: initial.appearanceRevision };
      expect(await fixture.provider.updateAppearance(firstClaim)).toMatchObject({ accepted: false, appearanceRevision: accepted.appearanceRevision });
      const claimedBack = await fixture.provider.updateAppearance({ ...firstClaim, expectedAppearanceRevision: accepted.appearanceRevision });
      expect(await fixture.provider.updateAppearance(claim)).toMatchObject({ accepted: true, ownsDefaults: false, appearanceRevision: claimedBack.appearanceRevision });
      await expect(fixture.provider.updateAppearance({ ...claim, claimFocus: false })).rejects.toMatchObject({ code: "VIEW_REVISION_CONFLICT" });
      await one.return!();
      fixture.ptys[0]!.output("\x1b]10;?\x07\x1b]11;#123456\x07");
      const snapshot = await fixture.provider.snapshot(reference);
      expect(fixture.ptys[0]!.writes).toEqual(["\x1b]10;rgb:0101/0202/0303\x1b\\"]);
      expect(snapshot.activeColorOverrides).toBe("\x1b]11;rgb:1212/3434/5656\x1b\\");
      await expect(fixture.provider.updateAppearance(firstClaim)).rejects.toMatchObject({ code: "VIEW_UNAVAILABLE" });
      await two.return!();
      fixture.ptys[0]!.exit(0);
      await fixture.provider.snapshot(reference);
      const restarted = await fixture.provider.restart(reference);
      fixture.ptys[1]!.output("\x1b]10;?;?\x07\x1b]111\x07\x1b]11;?\x07");
      await fixture.provider.snapshot(ref(fixture.scope, restarted));
      expect(fixture.ptys[1]!.writes).toEqual(["\x1b]10;rgb:0101/0202/0303\x1b\\\x1b]11;rgb:1212/3434/5656\x1b\\", "\x1b]11;rgb:0000/0000/0000\x1b\\"]);
    } finally { await fixture.dispose(); }
  });

  test("runs a real local PTY, preserves it across client disconnect and confirms process cleanup", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "joko-terminal-native-"));
    const scope: TerminalScope = { sessionId: "native-test", targetId: "native-target", workspaceRoot: await realpath(workspace) };
    const provider = new TerminalProvider();
    try {
      const shells = await provider.discoverShells();
      const selected = shells.find((candidate) => candidate.id === (process.platform === "win32" ? "cmd" : "sh"));
      expect(selected).toBeDefined();
      const descriptor = await provider.create({ ...scope, initialPalette: palette, id: "real", shellId: selected!.id });
      expect(descriptor.pid).toBeGreaterThan(0);
      const reference = ref(scope, descriptor);
      const stream = provider.stream({ ...reference, appearance: appearance() });
      await stream.next();
      await stream.return!();
      const marker = `JOKO_TTY_${Date.now()}`;
      await provider.input({ ...reference, data: `"${process.execPath}" -e "process.stdout.write('${marker}:'+process.stdin.isTTY+':'+process.stdout.isTTY+'\\r\\n')"\r` });
      await vi.waitFor(async () => {
        expect((await provider.snapshot(reference)).serialized).toContain(`${marker}:true:true`);
      }, { timeout: 12_000, interval: 50 });
      await provider.resize({ ...reference, cols: 92, rows: 28 });
      await provider.input({ ...reference, data: process.platform === "win32" ? "exit /b 7\r" : "exit 7\r" });
      await vi.waitFor(async () => {
        expect((await provider.snapshot(reference)).terminal).toMatchObject({ status: "exited", exitCode: 7 });
      }, { timeout: 5000, interval: 50 });
      const restarted = await provider.restart(reference);
      expect(restarted.pid).toBeGreaterThan(0);
      expect(restarted).toMatchObject({ cols: 92, rows: 28, shellId: selected!.id });
      expect(provider.hasActiveTerminals()).toBe(true);
      await provider.close(ref(scope, restarted));
      expect(provider.hasActiveTerminals()).toBe(false);
    } finally { await provider.dispose(); await rm(workspace, { recursive: true, force: true }); }
  }, 25_000);

  test.runIf(process.platform === "win32")("keeps actual ConPTY process ids and output separate through interleaved starts and restarts", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "joko-conpty-"));
    const scope = { sessionId: "owner", targetId: "local", workspaceRoot: await realpath(workspace) };
    const provider = new TerminalProvider();
    const start = (id: string) => provider.create({ ...scope, id, initialPalette: palette, program: {
      command: process.execPath, args: ["-e", "console.log(process.argv[1] + ':' + process.pid); setTimeout(() => {}, 25000)", id]
    } });
    const verify = async (group: TerminalDescriptor[]) => {
      expect(new Set(group.map(job => job.pid)).size).toBe(group.length);
      for (const job of group) {
        expect(job.pid).toBeGreaterThan(0);
        await vi.waitFor(async () => {
          const output = await provider.readOutput(scope, job.id);
          expect(output.data).toContain(`${job.id}:${job.pid}`);
          for (const other of group) if (other !== job) expect(output.data).not.toContain(`${other.id}:${other.pid}`);
        }, { timeout: 8000 });
      }
    };
    try {
      const [a, b, c] = await Promise.all([start("first"), start("second"), start("third")]);
      await verify([a, b, c]);
      await provider.kill(ref(scope, a));
      const [replacement, fresh] = await Promise.all([
        provider.restart(ref(scope, a)), start("fourth"), provider.close(ref(scope, c))
      ]);
      expect(replacement.generation).toBeGreaterThan(a.generation);
      await verify([replacement, b, fresh]);
      await provider.closeSession(scope.sessionId);
      expect(provider.hasActiveTerminals()).toBe(false);
    } finally { await provider.dispose(); await rm(workspace, { recursive: true, force: true }); }
  }, 45_000);

  test("waits for cancelled asynchronous creation and restart hosts to close before releasing a task", async () => {
    const fixture = await setup();
    try {
      for (const kind of ["create", "restart"] as const) {
        let reference: TerminalReference | undefined;
        if (kind === "restart") {
          const descriptor = await fixture.provider.create({ ...fixture.scope, id: kind });
          reference = ref(fixture.scope, descriptor);
          fixture.ptys.at(-1)!.exit(0);
          await fixture.provider.snapshot(reference);
        }
        let complete!: (pty: TerminalPty) => void;
        fixture.spawn.mockImplementationOnce(() => new Promise((done) => { complete = done; }));
        const pending = kind === "create" ? fixture.provider.create({ ...fixture.scope, id: kind }) : fixture.provider.restart(reference!);
        const rejected = expect(pending).rejects.toMatchObject({ code: "ABORTED", stateMayHaveChanged: false });
        await vi.waitFor(() => expect(complete).toBeTypeOf("function"));
        const closing = fixture.provider.closeSession(fixture.scope.sessionId);
        expect(fixture.provider.hasActiveTerminals()).toBe(true);
        const late = new FakePty();
        complete(late);
        await closing;
        await rejected;
        expect(late.killCalls).toBe(1);
        expect(fixture.provider.list(fixture.scope)).toEqual([]);
        expect(fixture.provider.hasActiveTerminals()).toBe(false);
      }
    } finally { await fixture.dispose(); }
  });

  test.each(["starting", "running"] as const)("retains a scope fence when a %s host cannot confirm its native process exit", async (phase) => {
    const fixture = await setup();
    try {
      if (phase === "starting") {
        fixture.spawn.mockRejectedValueOnce(new TerminalError("CLEANUP_UNKNOWN", "Native process exit is unconfirmed.", true));
        await expect(fixture.provider.create({ ...fixture.scope, id: "uncertain" })).rejects.toMatchObject({ code: "CLEANUP_UNKNOWN", stateMayHaveChanged: true });
        await expect(fixture.provider.create({ ...fixture.scope, id: "uncertain" })).rejects.toMatchObject({ code: "CLEANUP_UNKNOWN" });
        expect(fixture.spawn).toHaveBeenCalledOnce();
      } else {
        const descriptor = await fixture.provider.create({ ...fixture.scope, id: "uncertain" });
        for (const listener of fixture.ptys[0]!.exitListeners) listener({ exitCode: -1, failureCode: "HOST_EXITED", processExitConfirmed: false });
        expect((await fixture.provider.snapshot(ref(fixture.scope, descriptor))).terminal.status).toBe("failed");
      }
      expect(fixture.provider.hasActiveTerminals()).toBe(true);
      await expect(fixture.provider.closeSession(fixture.scope.sessionId)).rejects.toMatchObject({ code: "CLEANUP_UNKNOWN", stateMayHaveChanged: true });
      await expect(fixture.provider.dispose()).rejects.toMatchObject({ code: "CLEANUP_UNKNOWN", stateMayHaveChanged: true });
      await expect(fixture.provider.dispose()).rejects.toMatchObject({ code: "CLEANUP_UNKNOWN", stateMayHaveChanged: true });
      expect(fixture.provider.hasActiveTerminals()).toBe(true);
    } finally {
      try { await fixture.dispose(); }
      catch (error) { expect(error).toMatchObject({ code: "CLEANUP_UNKNOWN" }); await rm(fixture.scope.workspaceRoot, { recursive: true, force: true }); }
    }
  });

  test("counts one unconfirmed terminal only once after a failed restart", async () => {
    const { provider, scope, ptys, dispose } = await setup({ maximumTerminals: 2, maximumTerminalsPerSession: 1 });
    try {
      const first = await provider.create({ ...scope, id: "original" });
      const original = ref(scope, first);
      for (const listener of ptys[0]!.exitListeners) {
        listener({ exitCode: -1, failureCode: "HOST_EXITED", processExitConfirmed: false });
      }
      await provider.snapshot(original);
      await expect(provider.restart(original)).rejects.toMatchObject({ code: "CLEANUP_UNKNOWN" });
      await expect(provider.create({ ...scope, id: "next" })).rejects.toMatchObject({ code: "TERMINAL_LIMIT" });
      await expect(provider.create({ ...scope, sessionId: "peer", id: "peer" })).resolves.toMatchObject({ status: "running" });
    } finally {
      for (const listener of ptys[0]!.exitListeners) listener({ exitCode: 0, processExitConfirmed: true });
      await dispose();
    }
  });

  test("reserves active owner slots for both creation and restart while retaining exited history", async () => {
    const { provider, scope, ptys, dispose } = await setup({ maximumTerminals: 2, maximumTerminalsPerSession: 1 });
    const peer = { ...scope, sessionId: "peer" };
    try {
      const first = await provider.create({ ...scope, id: "original" });
      ptys[0]!.exit(0);
      const original = ref(scope, first);
      expect((await provider.snapshot(original)).terminal.exitConfirmed).toBe(true);

      const [second] = await Promise.all([
        provider.create({ ...scope, id: "next" }),
        expect(provider.restart(original)).rejects.toMatchObject({ code: "TERMINAL_LIMIT" })
      ]);
      await expect(provider.restart(original)).rejects.toMatchObject({ code: "TERMINAL_LIMIT" });
      await provider.create({ ...peer, id: "independent" });
      expect(provider.list(scope)).toHaveLength(2);

      ptys[1]!.exit(0);
      await provider.snapshot(ref(scope, second));
      const [restarted] = await Promise.all([
        provider.restart(original),
        expect(provider.create({ ...scope, id: "overlap" })).rejects.toMatchObject({ code: "TERMINAL_LIMIT" })
      ]);
      expect(restarted.status).toBe("running");
      expect(ptys).toHaveLength(4);
    } finally {
      await dispose();
    }
  });

  test("excludes confirmed exited history from active concurrency capacity while guarding active, unconfirmed, restarting, and bounded settled records", async () => {
    const fixture = await setup({ maximumTerminals: 2, maximumSettledTerminals: 2 });
    try {
      const first = await fixture.provider.create({ ...fixture.scope, id: "t-1" });
      const second = await fixture.provider.create({ ...fixture.scope, id: "t-2" });
      await expect(fixture.provider.create({ ...fixture.scope, id: "t-3" }))
        .rejects.toMatchObject({ code: "TERMINAL_LIMIT" });

      // Confirmed exit frees an active concurrency slot while keeping retained history readable.
      fixture.ptys[0]!.output("first output\r\n");
      fixture.ptys[0]!.exit(0);
      const firstExited = (await fixture.provider.snapshot(ref(fixture.scope, first))).terminal;
      expect(firstExited).toMatchObject({ status: "exited", exitConfirmed: true });

      const third = await fixture.provider.create({ ...fixture.scope, id: "t-3" });
      expect(third.status).toBe("running");
      expect(fixture.provider.list(fixture.scope).map((item) => item.id).sort()).toEqual(["t-1", "t-2", "t-3"]);

      // Restarting a retained exited terminal is rejected while active slots (t-2, t-3) are full.
      await expect(fixture.provider.restart(ref(fixture.scope, firstExited)))
        .rejects.toMatchObject({ code: "TERMINAL_LIMIT" });

      // Unconfirmed exit MUST continue occupying its active slot.
      for (const listener of fixture.ptys[1]!.exitListeners) {
        listener({ exitCode: -1, failureCode: "HOST_EXITED", processExitConfirmed: false });
      }
      expect((await fixture.provider.snapshot(ref(fixture.scope, second))).terminal).toMatchObject({
        status: "failed",
        exitConfirmed: false
      });
      await expect(fixture.provider.create({ ...fixture.scope, id: "t-4" }))
        .rejects.toMatchObject({ code: "TERMINAL_LIMIT" });

      // Confirmed exit of t-3 frees a slot so restarting t-1 now succeeds.
      fixture.ptys[2]!.exit(0);
      await fixture.provider.snapshot(ref(fixture.scope, third));
      const restarted = await fixture.provider.restart(ref(fixture.scope, firstExited));
      expect(restarted.status).toBe("running");

      // Bounded settled retention evicts the oldest settled terminal (t-3) once > maximumSettledTerminals (2).
      fixture.ptys[3]!.exit(0);
      await fixture.provider.snapshot(ref(fixture.scope, restarted));
      const fourth = await fixture.provider.create({ ...fixture.scope, id: "t-4" });
      fixture.ptys[4]!.exit(0);
      await fixture.provider.snapshot(ref(fixture.scope, fourth));
      expect(fixture.provider.list(fixture.scope).map((item) => item.id).sort()).toEqual(["t-1", "t-2", "t-4"]);

      // Confirm t-2 exit so fixture.dispose() cleans up without CLEANUP_UNKNOWN.
      for (const listener of fixture.ptys[1]!.exitListeners) {
        listener({ exitCode: 0, processExitConfirmed: true });
      }
    } finally {
      await fixture.dispose();
    }
  });

  test("spawns direct programs without shell interpolation and rejects direct programs on remote scopes", async () => {
    const fixture = await setup({ environment: { PATH: dirname(process.execPath) } });
    try {
      const created = await fixture.provider.create({
        ...fixture.scope,
        id: "direct-prog",
        program: { command: "node", args: ["-e", "console.log('hi; $(not-shell)')"] }
      });
      expect(created.shellId).toBe("program");
      expect(fixture.spawn).toHaveBeenCalledWith(
        await realpath(process.execPath),
        ["-e", "console.log('hi; $(not-shell)')"],
        expect.objectContaining({ cwd: fixture.scope.workspaceRoot }),
        expect.any(AbortSignal)
      );
      expect(fixture.shells).not.toHaveBeenCalled();
      await fixture.provider.kill(ref(fixture.scope, created));
      await fixture.provider.restart(ref(fixture.scope, created));
      expect(fixture.spawn.mock.calls[1]![0]).toBe(await realpath(process.execPath));
    } finally {
      await fixture.dispose();
    }

    const remote = remoteSetup();
    try {
      await expect(remote.provider.create({
        ...remote.scope,
        id: "remote-prog",
        program: { command: "node", args: ["-v"] }
      })).rejects.toMatchObject({ code: "REMOTE_TERMINAL_UNSUPPORTED" });
    } finally {
      await remote.provider.dispose();
    }
  });

  test("does not search the workspace, relative PATH entries or the service environment for missing programs", async () => {
    const fixture = await setup({ environment: { PATH: ["", ".", "child"].join(delimiter) } });
    try {
      const local = join(fixture.scope.workspaceRoot, process.platform === "win32" ? "node.exe" : "node");
      await writeFile(local, "fixture", { mode: 0o755 });
      const program = { command: "node", args: [] };
      await expect(fixture.provider.create({ ...fixture.scope, id: "missing", program }))
        .rejects.toMatchObject({ code: "SPAWN_FAILED", stateMayHaveChanged: false });
      expect(fixture.spawn).not.toHaveBeenCalled();
      expect(fixture.provider.hasActiveTerminals()).toBe(false);
      await fixture.provider.create({ ...fixture.scope, id: "explicit", program: { ...program, command: "./node" } });
      expect(fixture.spawn.mock.calls[0]![0]).toBe(await realpath(local));
    } finally { await fixture.dispose(); }
  });

  test("reads bounded output non-destructively by cursor, signals reset on eviction or generation change, and retains output after kill", async () => {
    const fixture = await setup({ maximumOutputFrames: 4 });
    try {
      const created = await fixture.provider.create({ ...fixture.scope, id: "cursor-job" });
      fixture.ptys[0]!.output("line-1\r\n");
      fixture.ptys[0]!.output("line-2\r\n");
      const first = await fixture.provider.readOutput(fixture.scope, "cursor-job");
      expect(first.resetRequired).toBe(false);
      expect(first.hasMore).toBe(false);
      expect(first.data).toContain("line-1");
      expect(first.data).toContain("line-2");

      // A second reader from cursor=0 reads the exact same non-destructive data.
      const independent = await fixture.provider.readOutput(fixture.scope, "cursor-job", { cursor: 0, expectedGeneration: created.generation });
      expect(independent.data).toBe(first.data);
      expect(independent.resetRequired).toBe(false);

      // Next chunk continues cleanly from nextCursor.
      fixture.ptys[0]!.output("line-3\r\n");
      const second = await fixture.provider.readOutput(fixture.scope, "cursor-job", {
        cursor: first.nextCursor,
        expectedGeneration: created.generation
      });
      expect(second.resetRequired).toBe(false);
      expect(second.data).toContain("line-3");
      expect(second.data).not.toContain("line-1");

      // Overrunning maximumOutputFrames marks old cursors as resetRequired.
      for (let i = 4; i <= 10; i += 1) {
        fixture.ptys[0]!.output(`line-${i}\r\n`);
      }
      const evicted = await fixture.provider.readOutput(fixture.scope, "cursor-job", {
        cursor: first.nextCursor,
        expectedGeneration: created.generation
      });
      expect(evicted.resetRequired).toBe(true);
      expect(evicted.data).toContain("line-10");

      // Mismatched generation also signals resetRequired.
      const wrongGen = await fixture.provider.readOutput(fixture.scope, "cursor-job", {
        cursor: evicted.nextCursor,
        expectedGeneration: created.generation + 99
      });
      expect(wrongGen.resetRequired).toBe(true);

      // Killing keeps settled output readable until close().
      await fixture.provider.kill(ref(fixture.scope, created));
      const afterStop = await fixture.provider.readOutput(fixture.scope, "cursor-job");
      expect(afterStop.terminal.status).toBe("closed");
      expect(afterStop.data).toContain("line-10");
    } finally {
      await fixture.dispose();
    }
  });
});

class FakePty implements TerminalPty {
  readonly pid = 123;
  readonly dataListeners = new Set<(data: string) => void>();
  readonly exitListeners = new Set<Parameters<TerminalPty["onExit"]>[0]>();
  readonly writes: string[] = [];
  readonly sizes: number[][] = [];
  killCalls = 0;
  paused = false;
  onData = (listener: (data: string) => void) => { this.dataListeners.add(listener); return { dispose: () => { this.dataListeners.delete(listener); } }; };
  onExit = (listener: Parameters<TerminalPty["onExit"]>[0]) => { this.exitListeners.add(listener); return { dispose: () => { this.exitListeners.delete(listener); } }; };
  output(data: string) { for (const listener of this.dataListeners) listener(data); }
  exit(exitCode: number) { for (const listener of this.exitListeners) listener({ exitCode }); }
  write(data: string | Buffer) { this.writes.push(data.toString()); }
  resize(cols: number, rows: number) { this.sizes.push([cols, rows]); }
  kill() { this.killCalls += 1; this.exit(0); }
  pause() { this.paused = true; }
  resume() { this.paused = false; }
}

const remoteShell: TerminalShell = { id: "remote-shell", label: "Remote shell", executable: "/bin/bash", args: ["-l"], isDefault: true };

function remoteSetup(enabled = true) {
  const scope = { sessionId: "remote-task", targetId: "remote-target", workspaceRoot: "/srv/project",
    remoteWorkspace: { kind: "ssh" as const, hostTargetId: "remote-target", hostId: "host-a", workspaceRoot: "/srv/project" }, initialPalette: palette };
  const ptys: FakePty[] = [];
  const runtime = {
    discoverShells: vi.fn<TerminalRuntime["discoverShells"]>(async () => [remoteShell]),
    canonicalDirectory: vi.fn<TerminalRuntime["canonicalDirectory"]>(async (root, cwd) => posix.resolve(root, cwd)),
    spawn: vi.fn<TerminalRuntime["spawn"]>(() => {
      const pty = new FakePty();
      ptys.push(pty);
      return {
        onData: pty.onData, onExit: pty.onExit, write: pty.write.bind(pty), resize: pty.resize.bind(pty),
        kill: pty.kill.bind(pty), pause: pty.pause.bind(pty), resume: pty.resume.bind(pty)
      };
    })
  };
  const resolveRuntime = vi.fn<NonNullable<ConstructorParameters<typeof TerminalProvider>[0]>["resolveRemoteRuntime"] & {}>(async () => runtime);
  const localSpawn = vi.fn<TerminalPtyFactory>(() => { throw new Error("Local spawn must not serve remote scopes."); });
  const localShells = vi.fn<() => Promise<readonly TerminalShell[]>>(async () => { throw new Error("Local discovery must not serve remote scopes."); });
  const provider = new TerminalProvider({ spawn: localSpawn, shells: localShells, ...(enabled ? { resolveRemoteRuntime: resolveRuntime } : {}) });
  return { provider, scope, runtime, resolveRuntime, localSpawn, localShells, ptys };
}

async function setup(options: ConstructorParameters<typeof TerminalProvider>[0] = {}) {
  const workspace = await mkdtemp(join(tmpdir(), "joko-terminal-"));
  await mkdir(join(workspace, "child"));
  const scope = { sessionId: "task", targetId: "target", workspaceRoot: await realpath(workspace), initialPalette: palette };
  const ptys: FakePty[] = [];
  const spawn = vi.fn<TerminalPtyFactory>(() => { const pty = new FakePty(); ptys.push(pty); return pty; });
  const shells = vi.fn<() => Promise<readonly TerminalShell[]>>(async () => [shell]);
  const provider = new TerminalProvider({ ...options, spawn, shells });
  return { provider, scope, spawn, shells, ptys, dispose: async () => { await provider.dispose(); await rm(workspace, { recursive: true, force: true }); } };
}

function ref(scope: TerminalScope, terminal: TerminalDescriptor): TerminalReference {
  return { ...scope, id: terminal.id, generation: terminal.generation };
}

function parsed(terminal: Terminal, data: string): Promise<void> {
  return new Promise((done) => terminal.write(data, done));
}
