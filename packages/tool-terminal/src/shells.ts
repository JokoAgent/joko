import { access, constants, readlink, realpath, stat } from "node:fs/promises";
import { basename, delimiter, dirname, isAbsolute, join, resolve, win32 } from "node:path";
import type { TerminalShell } from "./types.js";

const ENVIRONMENT_KEYS = [
  "PATH", "PATHEXT", "SystemRoot", "SystemDrive", "WINDIR", "COMSPEC", "OS",
  "HOME", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA", "PROGRAMDATA",
  "USER", "USERNAME", "LOGNAME", "TEMP", "TMP", "TMPDIR", "LANG", "LANGUAGE", "LC_ALL", "LC_CTYPE", "TZ",
  "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_RUNTIME_DIR"
] as const;

export interface TerminalShellDiscoveryHooks {
  readonly platform?: NodeJS.Platform;
  readonly resolveRealpath?: (path: string) => Promise<string>;
  readonly isRegularFile?: (path: string) => Promise<boolean>;
  readonly readSymbolicLink?: (path: string) => Promise<string>;
  readonly checkExecutable?: (path: string) => Promise<void>;
}

/** Relative to a verified installation marker. The paired Node probe
 * receives this same table without inheriting the controller's PATH. */
export const WINDOWS_GIT_BASH_LAYOUT = {
  git: ["bash.exe", "../bin/bash.exe", "../usr/bin/bash.exe"],
  launcher: ["bin/bash.exe", "usr/bin/bash.exe"],
  subsystem: ["../../bin/bash.exe", "../../usr/bin/bash.exe"],
  subsystemNames: ["usr", "ucrt64", "clangarm64", "clang32", "clang64"]
} as const;

const localWindowsPath = (path: string) => /^[a-z]:[\\/]/iu.test(path) && !/[\u0000-\u001f]/u.test(path);

function windowsSearchPath(path: string): string[] {
  const directories = new Map<string, string>();
  for (const raw of path.split(";")) {
    const dir = win32.normalize(raw.trim().replace(/^"|"$/gu, ""));
    if (!localWindowsPath(dir)) continue;
    const key = dir.toLowerCase().replace(/\\$/u, "");
    if (!directories.has(key)) directories.set(key, dir);
  }
  return [...directories.values()];
}

/** Resolve a direct command using only the captured terminal PATH. Never let
 * the native host search its own working directory or choose a shell shim. */
export async function resolveTerminalProgram(command: string, cwd: string, path: string): Promise<string | undefined> {
  const windows = process.platform === "win32";
  if (windows && !localWindowsPath(command) && (/^[\\/]/u.test(command) || command.includes(":"))) return undefined;
  const explicit = command.includes("/") || windows && command.includes("\\");
  const directories = explicit ? [cwd] : windows ? windowsSearchPath(path) : path.split(delimiter).filter(isAbsolute);
  const file = windows && win32.extname(command) === "" ? command + ".exe" : command;
  if (windows && !/\.(exe|com)$/iu.test(file)) return undefined;
  for (const directory of directories) {
    const candidate = resolve(directory, file);
    if (await firstExecutable([candidate], process.platform, {})) {
      // Invocations through symlinks can depend on argv[0].
      return candidate;
    }
  }
  return undefined;
}

async function findInteractiveGitBash(directories: readonly string[], hooks: TerminalShellDiscoveryHooks): Promise<string | undefined> {
  const layout = WINDOWS_GIT_BASH_LAYOUT;
  const visited = new Set<string>();
  for (const directory of directories) {
    for (const marker of ["git.exe", "git-bash.exe"]) {
      const installed = await firstExecutable([win32.join(directory, marker)], "win32", hooks);
      if (!installed || win32.basename(installed.executable).toLowerCase() !== marker) continue;
      const root = win32.dirname(installed.executable);
      const subsystem = win32.basename(win32.dirname(root)).toLowerCase();
      const locations: string[] = [...(marker === "git.exe" ? layout.git : layout.launcher)];
      if (marker === "git.exe" && win32.basename(root).toLowerCase() === "bin"
        && (subsystem.startsWith("mingw") || layout.subsystemNames.some(name => name === subsystem))) {
        locations.push(...layout.subsystem);
      }
      for (const component of locations) {
        const path = win32.join(root, component);
        const key = path.toLowerCase();
        if (visited.has(key)) continue;
        visited.add(key);
        const bash = await firstExecutable([path], "win32", hooks);
        if (bash && win32.basename(bash.executable).toLowerCase() === "bash.exe") return bash.executable;
      }
    }
  }
  return undefined;
}

/** Only operating-system, locale and shell profile paths cross the service/PTY boundary. */
export function terminalEnvironment(
  source: Readonly<NodeJS.ProcessEnv> = process.env,
  platform: NodeJS.Platform = process.platform
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const name of ENVIRONMENT_KEYS) {
    const key = platform === "win32"
      ? Object.keys(source).find((candidate) => candidate.toLowerCase() === name.toLowerCase())
      : name;
    const value = key === undefined ? undefined : source[key];
    if (typeof value === "string" && !value.includes("\0")) result[name] = value;
  }
  result.TERM = "xterm-256color";
  result.COLORTERM = "truecolor";
  if (platform === "darwin" && !result.LC_ALL?.trim()
    && /^(?:C|POSIX)$/iu.test(result.LC_CTYPE?.trim() || result.LANG?.trim() || "C")) {
    result.LC_CTYPE = "UTF-8";
  }
  return result;
}

export async function discoverTerminalShells(
  source: Readonly<NodeJS.ProcessEnv> = process.env,
  hooks: TerminalShellDiscoveryHooks = {}
): Promise<TerminalShell[]> {
  const platform = hooks.platform ?? process.platform;
  const pathApi = platform === "win32" ? win32 : { delimiter, dirname, isAbsolute, join, basename };
  const environment = terminalEnvironment(source, platform);
  const pathDirectories = platform === "win32" ? windowsSearchPath(environment.PATH ?? "")
    : (environment.PATH ?? "").split(delimiter).filter(value => isAbsolute(value));
  const definitions: {
    id: string;
    label: string;
    candidates: string[];
    windowsAppAliasCandidates?: string[];
    args: string[];
  }[] = [];
  const search = (file: string) => pathDirectories.map((directory) => pathApi.join(directory, file));
  if (platform === "win32") {
    const windows = environment.SystemRoot ?? environment.WINDIR;
    const envCaseInsensitive = (target: string): string | undefined => {
      const key = Object.keys(source).find((candidate) => candidate.toLowerCase() === target.toLowerCase());
      const value = key === undefined ? undefined : source[key];
      return typeof value === "string" && !value.includes("\0") ? value : undefined;
    };
    const programFiles = envCaseInsensitive("ProgramFiles");
    const programFilesX86 = envCaseInsensitive("ProgramFiles(x86)");
    const localAppData = environment.LOCALAPPDATA;
    const gitBash = await findInteractiveGitBash(pathDirectories, hooks);
    const pwshPathCandidates = search("pwsh.exe");
    definitions.push(
      {
        id: "pwsh",
        label: "PowerShell",
        candidates: [
          ...pwshPathCandidates,
          ...(programFiles === undefined ? [] : [win32.join(programFiles, "PowerShell", "7", "pwsh.exe")])
        ],
        windowsAppAliasCandidates: [
          ...pwshPathCandidates,
          ...(localAppData === undefined ? [] : [win32.join(localAppData, "Microsoft", "WindowsApps", "pwsh.exe")])
        ],
        args: ["-NoLogo"]
      },
      { id: "powershell", label: "Windows PowerShell", candidates: [...search("powershell.exe"), ...(windows === undefined ? [] : [win32.join(windows, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")])], args: ["-NoLogo"] },
      { id: "cmd", label: "Command Prompt", candidates: [...(environment.COMSPEC === undefined ? [] : [environment.COMSPEC]), ...(windows === undefined ? [] : [win32.join(windows, "System32", "cmd.exe")]), ...search("cmd.exe")], args: ["/d"] },
      {
        id: "gitbash",
        label: "Git Bash",
        candidates: [
          ...(gitBash === undefined ? [] : [gitBash]),
          ...(programFiles === undefined ? [] : [win32.join(programFiles, "Git", "bin", "bash.exe")]),
          ...(programFilesX86 === undefined ? [] : [win32.join(programFilesX86, "Git", "bin", "bash.exe")]),
          ...(localAppData === undefined ? [] : [
            win32.join(localAppData, "Programs", "Git", "bin", "bash.exe"),
            win32.join(localAppData, "Git", "bin", "bash.exe")
          ])
        ],
        args: ["--login", "-i"]
      },
      { id: "wsl", label: "WSL", candidates: [...search("wsl.exe"), ...(windows === undefined ? [] : [win32.join(windows, "System32", "wsl.exe")])], args: [] }
    );
  } else {
    for (const id of ["zsh", "bash", "fish", "sh"]) {
      definitions.push({ id, label: id, candidates: [...search(id), `/bin/${id}`, `/usr/bin/${id}`], args: [] });
    }
  }
  const discovered: { shell: TerminalShell; autoDetect: boolean }[] = [];
  for (const definition of definitions) {
    const resolved = await firstExecutable(
      definition.candidates,
      platform,
      hooks,
      definition.windowsAppAliasCandidates
    );
    if (resolved !== undefined) discovered.push({
      shell: {
        id: definition.id,
        label: definition.label,
        executable: resolved.executable,
        args: definition.args,
        isDefault: false
      },
      autoDetect: resolved.autoDetect
    });
  }
  let selected = (discovered.find((entry) => entry.autoDetect) ?? discovered[0])?.shell;
  if (platform !== "win32") {
    const preferred = source.SHELL?.trim();
    const resolved = preferred ? await firstExecutable([preferred], platform, hooks) : undefined;
    if (preferred !== undefined && resolved !== undefined) {
      const executable = resolved.executable;
      const name = basename(preferred);
      selected = discovered.find((entry) => entry.shell.executable === executable && entry.shell.id === name)?.shell
        ?? (name === basename(executable) ? discovered.find((entry) => entry.shell.executable === executable)?.shell : undefined);
      if (selected === undefined) {
        selected = { id: "login-shell", label: basename(preferred), executable: preferred, args: [], isDefault: false };
        discovered.push({ shell: selected, autoDetect: true });
      }
    }
  }
  return discovered.map(({ shell }) => ({ ...shell, isDefault: shell === selected }));
}

async function firstExecutable(
  candidates: readonly string[],
  platform: NodeJS.Platform,
  hooks: TerminalShellDiscoveryHooks,
  windowsAppAliasCandidates: readonly string[] = []
): Promise<{ readonly executable: string; readonly autoDetect: boolean } | undefined> {
  const isPathAbsolute = platform === "win32" ? localWindowsPath : isAbsolute;
  const resolveReal = hooks.resolveRealpath ?? realpath;
  const isFile = hooks.isRegularFile ?? (async (target: string) => (await stat(target)).isFile());
  const ensureExecutable = hooks.checkExecutable ?? (async (target: string) => {
    await access(target, constants.X_OK);
  });
  for (const candidate of candidates) {
    if (!isPathAbsolute(candidate)) continue;
    try {
      const path = await resolveReal(candidate);
      if (platform === "win32" && !localWindowsPath(path)) continue;
      if (!(await isFile(path))) continue;
      if (platform !== "win32") await ensureExecutable(path);
      return { executable: path, autoDetect: true };
    } catch {
      // Unavailable candidates are omitted; explicit selection never silently changes shell.
    }
  }
  if (platform === "win32") {
    const readLink = hooks.readSymbolicLink ?? readlink;
    for (const candidate of windowsAppAliasCandidates) {
      if (!localWindowsPath(candidate) || !/[\\/]WindowsApps[\\/][^\\/]+$/iu.test(candidate)) continue;
      try {
        const target = win32.resolve(win32.dirname(candidate), await readLink(candidate));
        if (localWindowsPath(target) && await isFile(target)) {
          return { executable: candidate, autoDetect: false };
        }
      } catch {
        // Unreadable or non-alias entries cannot be offered.
      }
    }
  }
  return undefined;
}
