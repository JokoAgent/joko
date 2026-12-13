import { access, constants, readlink, realpath, stat } from "node:fs/promises";
import { basename, delimiter, dirname, isAbsolute, join, win32 } from "node:path";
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
  const pathDirectories = (environment.PATH ?? "")
    .split(platform === "win32" ? ";" : delimiter)
    .filter((value) => pathApi.isAbsolute(value));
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
    const gitExecutable = await firstExecutable(search("git.exe"), platform, hooks);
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
          ...(gitExecutable === undefined ? [] : [
            win32.join(win32.dirname(gitExecutable.executable), "bash.exe"),
            win32.join(win32.dirname(win32.dirname(gitExecutable.executable)), "bin", "bash.exe")
          ]),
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
  const isPathAbsolute = platform === "win32" ? win32.isAbsolute : isAbsolute;
  const resolveReal = hooks.resolveRealpath ?? realpath;
  const isFile = hooks.isRegularFile ?? (async (target: string) => (await stat(target)).isFile());
  const ensureExecutable = hooks.checkExecutable ?? (async (target: string) => {
    await access(target, constants.X_OK);
  });
  for (const candidate of candidates) {
    if (!isPathAbsolute(candidate)) continue;
    try {
      const path = await resolveReal(candidate);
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
      if (!win32.isAbsolute(candidate) || !/[\\/]WindowsApps[\\/][^\\/]+$/iu.test(candidate)) continue;
      try {
        const target = win32.resolve(win32.dirname(candidate), await readLink(candidate));
        if (await isFile(target)) {
          return { executable: candidate, autoDetect: false };
        }
      } catch {
        // Unreadable or non-alias entries cannot be offered.
      }
    }
  }
  return undefined;
}
