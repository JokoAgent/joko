import { existsSync, promises as fileSystem } from "node:fs";
import path, { win32 } from "node:path";

import type {
  ComputerCommandRunner,
  ComputerHostPlatform
} from "./process-runner.js";

export interface ProcessSnapshotEntry {
  readonly pid: number;
  readonly parent_pid?: number;
  readonly name?: string;
  readonly command?: string;
  readonly cwd?: string;
  readonly executable?: string;
}

interface ProcessSnapshot {
  readonly available: boolean;
  readonly processes: ReadonlyMap<number, ProcessSnapshotEntry>;
}

export interface ComputerProcessSnapshotReaderOptions {
  readonly platform: ComputerHostPlatform;
  readonly runner: ComputerCommandRunner;
  readonly pathExists?: (candidate: string) => boolean;
  readonly now?: () => number;
}

export class ComputerProcessSnapshotReader {
  readonly #platform: ComputerHostPlatform;
  readonly #runner: ComputerCommandRunner;
  readonly #pathExists: (candidate: string) => boolean;
  readonly #now: () => number;
  #cache: { readonly expiresAt: number; readonly snapshot: ProcessSnapshot } | undefined;

  constructor(options: ComputerProcessSnapshotReaderOptions) {
    this.#platform = options.platform;
    this.#runner = options.runner;
    this.#pathExists = options.pathExists ?? existsSync;
    this.#now = options.now ?? Date.now;
  }

  async enrichAndFilter(
    payload: Readonly<Record<string, unknown>>,
    arguments_: Readonly<Record<string, unknown>>,
    signal?: AbortSignal,
    observed?: ProcessSnapshot
  ): Promise<Readonly<Record<string, unknown>>> {
    const directWindows = Array.isArray(payload["windows"]) ? payload["windows"] : undefined;
    const data = isRecord(payload["data"]) ? payload["data"] : undefined;
    const nestedWindows = Array.isArray(data?.["windows"]) ? data["windows"] : undefined;
    const rawWindows = directWindows ?? nestedWindows;
    if (rawWindows === undefined) return payload;
    const pidFilter = validPid(arguments_["pid"]);
    const windows = rawWindows.filter(isRecord).filter(window => pidFilter === undefined || window["pid"] === pidFilter);
    const needsSnapshot = windows.some((window) => validPid(window["pid"]) !== undefined);
    // A targeted read must not enumerate unrelated Windows commands or
    // replace the complete snapshot used by subsequent unscoped calls.
    const snapshot = observed ?? (!needsSnapshot
      ? { available: true, processes: new Map<number, ProcessSnapshotEntry>() }
      : this.#platform === "win32" && pidFilter !== undefined
        ? await this.#read(signal, pidFilter)
        : await this.#snapshot(hasProcessFilter(arguments_), signal));
    const workspaceCache = new Map<string, string | undefined>();
    const enriched = await Promise.all(windows.map(async (window) => {
      const pid = validPid(window["pid"]);
      let processInfo = pid === undefined ? undefined : snapshot.processes.get(pid);
      if (processInfo !== undefined && this.#platform === "linux" && processInfo.cwd === undefined && !observed) {
        try {
          processInfo = { ...processInfo, cwd: await fileSystem.readlink(`/proc/${processInfo.pid}/cwd`) };
        } catch {
          // Processes can exit or deny inspection between the snapshot and enrichment.
        }
      }
      const processPayload = processInfo === undefined
        ? pid === undefined ? undefined : { pid }
        : {
            pid: processInfo.pid,
            ...(processInfo.parent_pid === undefined ? {} : { parent_pid: processInfo.parent_pid }),
            ...(processInfo.name === undefined ? {} : { name: processInfo.name }),
            ...(processInfo.command === undefined ? {} : { command: redactProcessCommand(processInfo.command) }),
            ...(processInfo.cwd === undefined ? {} : { cwd: processInfo.cwd }),
            ...(processInfo.executable === undefined ? {} : { executable: processInfo.executable })
          };
      // Only a process table entry for this PID can supply host enrichment.
      const { process: _process, identity: _identity, ...details } = window;
      return {
        ...details,
        ...(processPayload === undefined ? {} : { process: processPayload }),
        ...(processPayload === undefined || !processInfo ? {} : { identity: this.#identity(window, processPayload, workspaceCache) })
      };
    }));
    const filtered = enriched.filter((window) => matchesWindowDetails(window, arguments_, this.#platform));
    const replacement = {
      ...(directWindows === undefined ? { ...data, windows: filtered } : undefined)
    };
    if (directWindows !== undefined) {
      return {
        ...payload,
        ...(!snapshot.available && hasProcessFilter(arguments_) ? { enrichment: "unavailable" } : {}),
        windows: filtered
      };
    }
    return {
      ...payload,
      ...(!snapshot.available && hasProcessFilter(arguments_) ? { enrichment: "unavailable" } : {}),
      data: replacement
    };
  }

  async hasDriverClients(signal?: AbortSignal): Promise<boolean | undefined> {
    // A cached window observation cannot prove that the driver is idle.
    const snapshot = await this.#read(signal);
    if (!snapshot.available || snapshot.processes.size === 0) return undefined;
    for (const entry of snapshot.processes.values()) {
      const command = entry.command?.trim();
      if (!command) {
        if (/^(?:cua-driver|CuaDriver)(?:\.exe)?$/iu.test(entry.name ?? "")) return undefined;
        continue;
      }
      if (/(?:^|[\\/"'])cua-?driver(?:\.exe)?["']?\s+["']?mcp["']?(?:\s|$)/iu.test(command)) return true;
    }
    return false;
  }

  /** wmctrl supplies window metadata but no trustworthy process names. */
  async localWindowProcesses(pids: ReadonlySet<number>, signal?: AbortSignal): Promise<ProcessSnapshot> {
    if (!pids.size) return { available: true, processes: new Map() };
    const snapshot = await this.#read(signal);
    const processes = new Map<number, ProcessSnapshotEntry>();
    for (const pid of pids) {
      const entry = snapshot.processes.get(pid);
      if (!entry) continue;
      signal?.throwIfAborted();
      const cwd = await fileSystem.readlink(`/proc/${pid}/cwd`).catch(() => undefined);
      processes.set(pid, { ...entry, cwd, ...(entry.command && { command: redactProcessCommand(entry.command) }) });
    }
    return { available: snapshot.available, processes };
  }

  async #snapshot(forceFresh: boolean, signal?: AbortSignal): Promise<ProcessSnapshot> {
    if (!forceFresh && this.#cache !== undefined && this.#cache.expiresAt > this.#now()) {
      return this.#cache.snapshot;
    }
    const snapshot = await this.#read(signal);
    if (snapshot.available) this.#cache = { expiresAt: this.#now() + 2_000, snapshot };
    return snapshot;
  }

  async #read(signal?: AbortSignal, pid?: number): Promise<ProcessSnapshot> {
    if (this.#platform === "unsupported") return { available: false, processes: new Map() };
    try {
      const result = this.#platform === "win32"
        ? await this.#runner.run({
            command: win32.join(process.env["SystemRoot"] ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
            systemPowerShellOnly: true,
            arguments: [
              "-NoLogo",
              "-NoProfile",
              "-NonInteractive",
              "-Mta",
              "-Command",
              // Node decodes the captured byte stream as UTF-8. Never let the
              // host console code page change a workspace path or command.
              // Select only the required fields in WMI. This also keeps the
              // initial query independent of loading the CIM cmdlet module.
              "$ErrorActionPreference='Stop'; [Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); "
                // Select-Object and ConvertTo-Json belong to the system Utility
                // module. Resolve it directly without scanning installed modules.
                + "$PSModuleAutoLoadingPreference='None'; "
                + "Import-Module ([IO.Path]::Combine($PSHOME,'Modules','Microsoft.PowerShell.Utility','Microsoft.PowerShell.Utility.psd1')); "
                + "$query=[System.Management.ManagementObjectSearcher]::new('"
                + "SELECT ProcessId,ParentProcessId,Name,ExecutablePath,CommandLine FROM Win32_Process"
                + (pid === undefined ? "" : ` WHERE ProcessId=${pid}`)
                + "'); try { $rows=$query.Get(); try { ConvertTo-Json -Compress -InputObject @("
                + "$rows | Select-Object ProcessId,ParentProcessId,Name,ExecutablePath,CommandLine)"
                + " } finally { $rows.Dispose() } } finally { $query.Dispose() }"
            ],
            timeoutMs: 4_000,
            signal,
            maximumStdoutBytes: 2 * 1024 * 1024,
            maximumStderrBytes: 16 * 1024
          })
        : await this.#runner.run({
            command: "ps",
            arguments: ["-eo", "pid=,ppid=,command="],
            timeoutMs: 1_500,
            signal,
            maximumStdoutBytes: 2 * 1024 * 1024,
            maximumStderrBytes: 16 * 1024
          });
      if (result.exitCode !== 0 || result.stdoutTruncated) return { available: false, processes: new Map() };
      const entries = this.#platform === "win32"
        ? parseWindowsProcesses(result.stdout)
        : parsePosixProcesses(result.stdout, this.#platform);
      if (!entries) return { available: false, processes: new Map() };
      return { available: true, processes: new Map(entries.map((entry) => [entry.pid, entry])) };
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") throw error;
      return { available: false, processes: new Map() };
    }
  }

  #identity(
    window: Readonly<Record<string, unknown>>,
    processInfo: ProcessSnapshotEntry,
    workspaceCache: Map<string, string | undefined>
  ): Readonly<Record<string, unknown>> {
    const app = typeof window["app_name"] === "string" ? window["app_name"].trim().toLowerCase() : "";
    const program = [processInfo.name, processInfo.command, processInfo.executable]
      .filter((value): value is string => typeof value === "string")
      .join(" ")
      .toLowerCase();
    const haystack = `${app} ${program}`;
    let kind = "unknown";
    let confidence = 0;
    const labels: string[] = [];
    if (app === "simulator" || app === "device hub"
      || /(?:^|[\\/])(?:simulator|device hub)\.app[\\/]|com\.apple\.(?:iphonesimulator|coresimulator)/u.test(program)) {
      kind = "ios-simulator";
      confidence = 0.8;
      labels.push("simulator");
    } else if (/\b(electron|electron-forge)\b/u.test(haystack)) {
      kind = "electron-dev";
      confidence = 0.75;
      labels.push("electron");
    } else if (/\b(pnpm|npm|yarn|node|tsx|vite)\b/u.test(haystack)) {
      kind = "node-dev";
      confidence = 0.65;
      labels.push("node");
    } else if (/\b(chrome|chromium|safari|firefox|edge|msedge)\b/u.test(haystack)) {
      kind = "browser";
      confidence = 0.7;
      labels.push("browser");
    } else if (/\b(terminal|iterm|powershell|cmd\.exe|windows terminal|wt\.exe)\b/u.test(haystack)) {
      kind = "terminal";
      confidence = 0.7;
      labels.push("terminal");
    }
    const candidates = [
      processInfo.cwd,
      ...commandPaths(processInfo.command, this.#platform),
      processInfo.executable
    ].filter((value): value is string => typeof value === "string" && value.trim() !== "");
    let workspaceRoot: string | undefined;
    for (const candidate of candidates) {
      workspaceRoot = findWorkspaceRoot(candidate, this.#platform, workspaceCache, this.#pathExists);
      if (workspaceRoot !== undefined) break;
    }
    if (workspaceRoot !== undefined) labels.push("workspace");
    return {
      kind,
      confidence,
      labels,
      ...windowInputAdvice(kind),
      ...(workspaceRoot === undefined ? {} : { workspace_root: workspaceRoot })
    };
  }
}

export function windowInputAdvice(kind: string): { readonly hints?: readonly string[] } {
  if (kind === "ios-simulator") {
    return { hints: [
      "Simulator and Device Hub ignore synthetic clicks and keystrokes, including foreground and accessibility input. " +
      "Use this window for observation. Use xcrun simctl or AXe for simulator operations."
    ] };
  }
  if (kind === "browser" || kind === "electron-dev") {
    return { hints: [
      "For web or Electron text fields, use set_value with a fresh element_token. " +
      "Background type_text is refused and foreground typing may be unreliable."
    ] };
  }
  return {};
}

// Host-side filters apply to the same visible values on native and X11 reads.
// A window's title or application label does not establish process ownership.
export function matchesWindowDetails(
  window: Readonly<Record<string, unknown>>,
  args: Readonly<Record<string, unknown>>,
  platform: ComputerHostPlatform
): boolean {
  const proc = isRecord(window["process"]) ? window["process"] : undefined;
  const identity = isRecord(window["identity"]) ? window["identity"] : undefined;
  const name = proc?.["name"];
  const executable = proc?.["executable"];
  const command = typeof proc?.["command"] === "string" ? proc["command"] : undefined;
  const query = normalizedFilter(args["query"]);
  if (query !== undefined) {
    const values = [
      window["window_id"], window["pid"], window["title"], window["app_name"], window["wm_class"],
      proc?.["pid"], proc?.["parent_pid"], name, command, proc?.["cwd"], executable,
      identity?.["kind"], identity?.["workspace_root"], ...(Array.isArray(identity?.["labels"]) ? identity["labels"] : [])
    ].filter(value => typeof value === "number" || typeof value === "string");
    if (!values.join(" ").toLowerCase().includes(query)) return false;
  }
  const processName = normalizedFilter(args["process_name"]);
  if (processName !== undefined) {
    const basename = typeof executable === "string" ? pathApi(platform).basename(executable) : undefined;
    if (![name, command, basename].some(value => typeof value === "string" && value.toLowerCase().includes(processName))) return false;
  }
  const root = args["workspace_root"];
  if (typeof root !== "string" || root.trim() === "") return true;
  const workspace = platform !== "win32" && root.startsWith("/") ? root : root.trim();
  return [proc?.["cwd"], executable, identity?.["workspace_root"], ...commandPaths(command, platform)].some(candidate =>
    typeof candidate === "string" && candidate.trim() !== "" && sameOrChildPath(candidate, workspace, platform)
  );
}

function parsePosixProcesses(output: string, platform: ComputerHostPlatform): readonly ProcessSnapshotEntry[] {
  const entries: ProcessSnapshotEntry[] = [];
  for (const line of output.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(.+)\s*$/u.exec(line);
    if (match?.[1] === undefined || match[2] === undefined) continue;
    const pid = Number(match[1]);
    const parentPid = Number(match[2]);
    const command = match[3]?.trim();
    if (!Number.isSafeInteger(pid) || pid <= 0) continue;
    const executable = executableFromCommand(command, platform);
    entries.push({
      pid,
      ...(Number.isSafeInteger(parentPid) && parentPid > 0 ? { parent_pid: parentPid } : {}),
      ...(executable === undefined ? {} : { name: pathApi(platform).basename(executable), executable }),
      ...(command === undefined ? {} : { command })
    });
  }
  return entries;
}

function parseWindowsProcesses(output: string): readonly ProcessSnapshotEntry[] | undefined {
  let parsed: unknown;
  try { parsed = JSON.parse(output.trim()); } catch { return undefined; }
  if (!Array.isArray(parsed) && !isRecord(parsed)) return undefined;
  const rows = Array.isArray(parsed) ? parsed : [parsed];
  const entries: ProcessSnapshotEntry[] = [];
  for (const row of rows) {
    if (!isRecord(row)) continue;
    const pid = Number(row["ProcessId"]);
    const parentPid = Number(row["ParentProcessId"]);
    if (!Number.isSafeInteger(pid) || pid <= 0) continue;
    entries.push({
      pid,
      ...(Number.isSafeInteger(parentPid) && parentPid > 0 ? { parent_pid: parentPid } : {}),
      ...(typeof row["Name"] === "string" ? { name: row["Name"] } : {}),
      ...(typeof row["CommandLine"] === "string" ? { command: row["CommandLine"] } : {}),
      ...(typeof row["ExecutablePath"] === "string" ? { executable: row["ExecutablePath"] } : {})
    });
  }
  return entries;
}

function executableFromCommand(command: string | undefined, platform: ComputerHostPlatform): string | undefined {
  const value = command?.trim();
  if (value === undefined || value === "") return undefined;
  if (value.startsWith('"')) return value.slice(1).split('"')[0] || undefined;
  if (platform === "darwin") {
    const app = /^(\/.+?\.app\/Contents\/MacOS\/[^\s]+(?: [^\s]+)*?)(?:\s+\/|\s+-|$)/u.exec(value)?.[1];
    if (app !== undefined) return app;
  }
  return value.split(/\s+/u)[0];
}

// Process tables expose a single line, not argv. Do not cut a quoted value
// at its first space or inspect a second argument inside a sensitive value.
function argumentEnd(command: string, start: number): number {
  let quote: string | undefined;
  for (let i = start; i < command.length; i++) {
    const ch = command[i]!;
    if (ch === "\\" && quote !== "'" && i + 1 < command.length) {
      i++;
    } else if (quote) {
      if (ch === quote) quote = undefined;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/u.test(ch)) return i;
  }
  return command.length;
}

function commandPaths(command: string | undefined, platform: ComputerHostPlatform): readonly string[] {
  if (command === undefined) return [];
  const paths: string[] = [];
  const absolute = platform === "win32" ? /(?:^|[=(])["']?([a-z]:[\\/].*)/iu : /(?:^|[=(])["']?(\/.*)/u;
  for (let start = 0; start < command.length;) {
    const end = argumentEnd(command, start);
    const argument = command.slice(start, end).replace(/^["']|["']$/gu, "");
    const candidate = absolute.exec(argument)?.[1];
    if (candidate) paths.push(candidate);
    start = end + 1;
  }
  return paths;
}

function findWorkspaceRoot(
  candidate: string,
  platform: ComputerHostPlatform,
  cache: Map<string, string | undefined>,
  pathExists: (candidate: string) => boolean
): string | undefined {
  const api = pathApi(platform);
  const normalized = api.resolve(candidate);
  if (cache.has(normalized)) return cache.get(normalized);
  let current = api.extname(normalized) !== "" ? api.dirname(normalized) : normalized;
  const fallbacks: string[] = [];
  for (let depth = 0; depth < 8; depth += 1) {
    if (pathExists(api.join(current, ".git")) || pathExists(api.join(current, "pnpm-workspace.yaml"))) {
      cache.set(normalized, current);
      return current;
    }
    if (pathExists(api.join(current, "package.json")) && !current.split(api.sep).includes("node_modules")) {
      fallbacks.push(current);
    }
    const parent = api.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  const fallback = fallbacks.at(-1);
  cache.set(normalized, fallback);
  return fallback;
}

function sameOrChildPath(candidate: string, parent: string, platform: ComputerHostPlatform): boolean {
  const api = pathApi(platform);
  const normalizedCandidate = comparePath(api.resolve(candidate), platform);
  const normalizedParent = comparePath(api.resolve(parent), platform);
  if (normalizedCandidate === normalizedParent) return true;
  const child = api.relative(normalizedParent, normalizedCandidate);
  return child !== "" && child !== ".." && !child.startsWith(`..${api.sep}`) && !api.isAbsolute(child);
}

export function redactProcessCommand(command: string): string {
  const line = command.replace(/\b(https?:\/\/)[^\s/@:]+:[^\s/@]+@/giu, "$1[credentials]@");
  const sensitive = /\b[A-Za-z_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH|COOKIE|API_KEY)[A-Za-z_]*=|(?:--?|\/)(?:token|secret|password|passwd|credential|authorization|api[-_]?key)(?:=|\s+)|\bBearer\s+/giu;
  let redacted = "", from = 0;
  for (let match = sensitive.exec(line); match; match = sensitive.exec(line)) {
    const start = sensitive.lastIndex;
    const before = line[match.index - 1];
    const wrapped = before === '"' || before === "'";
    let end = argumentEnd(line, wrapped ? match.index - 1 : start);
    if (line.slice(start, end).toLowerCase() === "bearer") {
      while (end < line.length && /\s/u.test(line[end]!)) end++;
      end = argumentEnd(line, end);
    }
    redacted += line.slice(from, start) + "[redacted]";
    from = wrapped && line[end - 1] === before ? end - 1 : end;
    sensitive.lastIndex = end;
  }
  redacted += line.slice(from);
  return redacted.length <= 16 * 1024 ? redacted : `${redacted.slice(0, 16 * 1024 - 1)}…`;
}

function hasProcessFilter(arguments_: Readonly<Record<string, unknown>>): boolean {
  return normalizedFilter(arguments_["workspace_root"]) !== undefined
    || normalizedFilter(arguments_["process_name"]) !== undefined;
}

function normalizedFilter(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim().toLowerCase() : undefined;
}

function validPid(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function pathApi(platform: ComputerHostPlatform): typeof path.posix {
  return platform === "win32" ? win32 : path.posix;
}

function comparePath(value: string, platform: ComputerHostPlatform): string {
  return platform === "win32" ? value.toLowerCase() : value;
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
