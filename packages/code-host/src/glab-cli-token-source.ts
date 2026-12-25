import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const GLAB_CONFIG_MAX_BYTES = 64 * 1024;
const GLAB_MAX_CONFIG_HOSTS = 16;
const POSITIVE_CACHE_TTL_MS = 5 * 60_000;
const NEGATIVE_CACHE_TTL_MS = 30_000;
const MAXIMUM_CACHED_HOSTS = 200;
const COMMAND_TIMEOUT_MS = 3_000;
const MAXIMUM_COMMAND_OUTPUT_BYTES = 8 * 1024;

export type GlabTokenFailureReason = "glab-missing" | "glab-not-logged-in" | "host-not-configured" | "no-token";

export type GlabTokenResult =
  | { readonly ok: true; readonly token: string }
  | { readonly ok: false; readonly reason: GlabTokenFailureReason; readonly authExpired?: boolean };

export interface GlabConfigSnapshot {
  readonly hosts: readonly string[];
  readonly fingerprint: string;
}

export type GlabExecCommand = (
  file: string,
  args: readonly string[],
  options: {
    readonly env: Readonly<Record<string, string>>;
    readonly timeoutMs: number;
    readonly maximumOutputBytes: number;
    readonly signal: AbortSignal;
  }
) => Promise<{ readonly ok: true; readonly stdout: string } | { readonly ok: false; readonly code?: string }>;

export interface GlabCliTokenSourceOptions {
  readonly exec?: GlabExecCommand;
  readonly binary?: () => string;
  readonly readConfigSnapshot?: () => GlabConfigSnapshot;
  readonly platform?: NodeJS.Platform;
  readonly home?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly exists?: (path: string) => boolean;
  readonly now?: () => number;
  readonly positiveCacheTtlMs?: number;
  readonly negativeCacheTtlMs?: number;
}

export function isValidGlabHost(host: unknown): host is string {
  if (typeof host !== "string" || host.length === 0 || host.length > 255) return false;
  const normalized = host.toLowerCase();
  if (normalized === "github.com" || !/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/u.test(normalized)) return false;
  try {
    return new URL(`https://${normalized}`).hostname === normalized;
  } catch {
    return false;
  }
}

export function glabConfigPaths(
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
  env: NodeJS.ProcessEnv = process.env
): readonly string[] {
  const custom = env["GLAB_CONFIG_DIR"]?.trim();
  if (custom) return [join(custom, "config.yml")];
  const out: string[] = [];
  const push = (directory: string) => {
    const file = join(directory, "glab-cli", "config.yml");
    if (!out.includes(file)) out.push(file);
  };
  const xdg = env["XDG_CONFIG_HOME"]?.trim();
  if (xdg) push(xdg);
  if (platform === "darwin") push(join(home, "Library", "Application Support"));
  else if (platform === "win32") push(env["APPDATA"]?.trim() || join(home, "AppData", "Roaming"));
  push(join(home, ".config"));
  return out;
}

export function parseGlabConfigHosts(content: string): readonly string[] {
  const lines = content.split(/\r?\n/u);
  const hosts: string[] = [];
  let inHosts = false;
  let hostIndent: number | null = null;
  let currentHost: string | null = null;
  let currentHttpOnly = false;
  const flush = () => {
    if (
      currentHost !== null &&
      !currentHttpOnly &&
      !currentHost.includes("*") &&
      !currentHost.includes(":") &&
      isValidGlabHost(currentHost) &&
      !hosts.includes(currentHost) &&
      hosts.length < GLAB_MAX_CONFIG_HOSTS
    ) {
      hosts.push(currentHost);
    }
    currentHost = null;
    currentHttpOnly = false;
  };
  for (const line of lines) {
    if (/^\s*(?:#.*)?$/u.test(line)) continue;
    if (!inHosts) {
      if (/^hosts:\s*(?:#.*)?$/u.test(line)) inHosts = true;
      continue;
    }
    if (/^\S/u.test(line)) {
      flush();
      break;
    }
    const indent = /^(\s+)/u.exec(line)?.[1]?.length ?? 0;
    if (hostIndent === null) hostIndent = indent;
    if (indent === hostIndent) {
      flush();
      const match = /^\s*(?:"([^"]+)"|'([^']+)'|([^\s:#]+))\s*:\s*(?:#.*)?$/u.exec(line);
      const raw = (match?.[1] ?? match?.[2] ?? match?.[3] ?? "").trim().toLowerCase();
      currentHost = raw || null;
      continue;
    }
    if (currentHost !== null && indent > hostIndent) {
      const protocol = /^\s*api_protocol\s*:\s*['"]?([a-z]+)['"]?\s*(?:#.*)?$/iu.exec(line)?.[1]?.toLowerCase();
      if (protocol !== undefined && protocol !== "https") currentHttpOnly = true;
    }
  }
  flush();
  return hosts;
}

export function systemGlabBinary(
  platform: NodeJS.Platform = process.platform,
  exists: (path: string) => boolean = existsSync,
  home: string = homedir(),
  env: NodeJS.ProcessEnv = process.env
): string {
  const executable = platform === "win32" ? "glab.exe" : "glab";
  const candidates = platform === "win32"
    ? [
        join(env["ProgramFiles"] ?? "C:\\Program Files", "glab", executable),
        join(home, ".local", "bin", executable)
      ]
    : [
        platform === "darwin" ? "/opt/homebrew/bin/glab" : "/usr/bin/glab",
        "/usr/local/bin/glab",
        "/home/linuxbrew/.linuxbrew/bin/glab",
        join(home, ".local", "bin", executable)
      ];
  return candidates.find(exists) ?? executable;
}

function readDefaultGlabConfigSnapshot(
  platform: NodeJS.Platform,
  home: string,
  env: NodeJS.ProcessEnv
): GlabConfigSnapshot {
  const hosts: string[] = [];
  const fingerprints: string[] = [];
  for (const file of glabConfigPaths(platform, home, env)) {
    try {
      const stat = statSync(file);
      if (!stat.isFile() || stat.size > GLAB_CONFIG_MAX_BYTES) continue;
      const bytes = readFileSync(file);
      if (bytes.length > GLAB_CONFIG_MAX_BYTES) continue;
      fingerprints.push(`${file}:${stat.mtimeMs}:${createHash("sha256").update(bytes).digest("hex")}`);
      for (const host of parseGlabConfigHosts(bytes.toString("utf8"))) {
        if (!hosts.includes(host) && hosts.length < GLAB_MAX_CONFIG_HOSTS) hosts.push(host);
      }
    } catch {
      // Missing or unreadable optional config location.
    }
  }
  return { hosts, fingerprint: fingerprints.join("|") };
}

function sanitizedGlabEnvironment(env: NodeJS.ProcessEnv): Record<string, string> {
  const allowed = new Set([
    "path",
    "home",
    "userprofile",
    "appdata",
    "localappdata",
    "systemroot",
    "systemdrive",
    "xdg_config_home",
    "glab_config_dir",
    "dbus_session_bus_address"
  ]);
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (value !== undefined && allowed.has(name.toLowerCase())) out[name] = value;
  }
  return out;
}

function runSystemGlabCommand(
  file: string,
  args: readonly string[],
  options: {
    readonly env: Readonly<Record<string, string>>;
    readonly timeoutMs: number;
    readonly maximumOutputBytes: number;
    readonly signal: AbortSignal;
  }
): Promise<{ readonly ok: true; readonly stdout: string } | { readonly ok: false; readonly code?: string }> {
  options.signal.throwIfAborted();
  return new Promise((resolve) => {
    try {
      execFile(
        file,
        [...args],
        {
          env: options.env,
          timeout: options.timeoutMs,
          maxBuffer: options.maximumOutputBytes,
          signal: options.signal,
          windowsHide: true
        },
        (error, stdout) => {
          if (error) {
            const code = (error as NodeJS.ErrnoException).code;
            resolve(typeof code === "string" ? { ok: false, code } : { ok: false });
            return;
          }
          resolve({ ok: true, stdout: String(stdout) });
        }
      );
    } catch {
      resolve({ ok: false, code: "EXEC_FAILED" });
    }
  });
}

interface CacheEntry {
  readonly result: GlabTokenResult;
  readonly fingerprint: string;
  readonly until: number;
  readonly rejected?: boolean;
  readonly rejectedToken?: string;
}

/**
 * Host-bound reader for `glab` CLI tokens.
 * Verifies the requested host is explicitly registered as HTTPS in `glab-cli/config.yml`
 * before invoking `glab`, caches per-host probes keyed by config fingerprint, and
 * deduplicates concurrent refreshes so one lookup never spawns redundant subprocesses.
 */
export class GlabCliTokenSource {
  readonly #exec: GlabExecCommand;
  readonly #binary: () => string;
  readonly #readConfigSnapshot: () => GlabConfigSnapshot;
  readonly #env: NodeJS.ProcessEnv;
  readonly #now: () => number;
  readonly #positiveTtlMs: number;
  readonly #negativeTtlMs: number;
  readonly #cache = new Map<string, CacheEntry>();
  readonly #inflight = new Map<string, Promise<GlabTokenResult>>();
  #generation = 0;

  constructor(options: GlabCliTokenSourceOptions = {}) {
    const platform = options.platform ?? process.platform;
    const home = options.home ?? homedir();
    const env = options.env ?? process.env;
    const exists = options.exists ?? existsSync;
    this.#exec = options.exec ?? runSystemGlabCommand;
    this.#binary = options.binary ?? (() => systemGlabBinary(platform, exists, home, env));
    this.#readConfigSnapshot = options.readConfigSnapshot ?? (() => readDefaultGlabConfigSnapshot(platform, home, env));
    this.#env = env;
    this.#now = options.now ?? Date.now;
    this.#positiveTtlMs = options.positiveCacheTtlMs ?? POSITIVE_CACHE_TTL_MS;
    this.#negativeTtlMs = options.negativeCacheTtlMs ?? NEGATIVE_CACHE_TTL_MS;
  }

  invalidate(): void {
    this.#generation += 1;
    this.#cache.clear();
    this.#inflight.clear();
  }

  invalidateNegativeCache(): void {
    for (const [host, entry] of this.#cache) {
      if (!entry.result.ok) this.#cache.delete(host);
    }
  }

  /** Bind the request to the original config even if another probe has already populated the new account. */
  bindAccount(rawHost: string, token: string): () => boolean {
    const host = rawHost.toLowerCase();
    const generation = this.#generation;
    const original = this.#cache.get(host);
    return () => {
      const current = this.#cache.get(host);
      return this.#generation === generation && original?.result.ok === true && original.result.token === token
        && current?.fingerprint === original.fingerprint && current.result.ok && current.result.token === token;
    };
  }

  rejectToken(rawHost: string, token?: string): boolean {
    const host = rawHost.toLowerCase();
    const snapshot = this.#safeSnapshot();
    if (token !== undefined) {
      const current = this.#cache.get(host);
      if (!current?.result.ok || current.result.token !== token || current.fingerprint !== snapshot.fingerprint
        || !snapshot.hosts.includes(host)) return false;
    }
    this.#setCache(host, {
      result: { ok: false, reason: "glab-not-logged-in", authExpired: true },
      fingerprint: snapshot.fingerprint,
      until: this.#now() + this.#negativeTtlMs,
      rejected: true,
      ...(token === undefined ? {} : { rejectedToken: token })
    });
    return true;
  }

  isRejected(rawHost: string): boolean {
    const host = rawHost.toLowerCase();
    const entry = this.#cache.get(host);
    if (!entry?.rejected || entry.until <= this.#now()) return false;
    return entry.fingerprint === this.#safeSnapshot().fingerprint;
  }

  async readTokenDetailed(rawHost: string, signal: AbortSignal): Promise<GlabTokenResult> {
    signal.throwIfAborted();
    if (!isValidGlabHost(rawHost)) return { ok: false, reason: "no-token" };
    const host = rawHost.toLowerCase();
    const snapshot = this.#safeSnapshot();
    if (!snapshot.hosts.includes(host)) {
      return { ok: false, reason: "host-not-configured" };
    }
    const cached = this.#cache.get(host);
    if (cached !== undefined && cached.fingerprint === snapshot.fingerprint && cached.until > this.#now()) {
      return cached.result;
    }
    const inflightKey = `${host}\0${snapshot.fingerprint}`;
    const existing = this.#inflight.get(inflightKey);
    if (existing !== undefined) {
      return raceAbort(existing, signal);
    }
    const generation = this.#generation;
    const probeAbort = new AbortController();
    const promise = this.#probeHost(host, probeAbort.signal)
      .then((result): GlabTokenResult => {
        const current = this.#safeSnapshot();
        if (!current.hosts.includes(host)) return { ok: false, reason: "host-not-configured" };
        if (this.#generation !== generation || current.fingerprint !== snapshot.fingerprint) {
          return { ok: false, reason: "no-token" };
        }
        this.#setCache(host, {
          result,
          fingerprint: snapshot.fingerprint,
          until: this.#now() + (result.ok ? this.#positiveTtlMs : this.#negativeTtlMs)
        });
        return result;
      })
      .finally(() => {
        if (this.#inflight.get(inflightKey) === promise) this.#inflight.delete(inflightKey);
      });
    this.#inflight.set(inflightKey, promise);
    return raceAbort(promise, signal);
  }

  async readToken(rawHost: string, signal: AbortSignal): Promise<string | undefined> {
    const result = await this.readTokenDetailed(rawHost, signal);
    return result.ok ? result.token : undefined;
  }

  async confirmToken(rawHost: string, expectedToken: string, signal: AbortSignal): Promise<boolean> {
    signal.throwIfAborted();
    if (!isValidGlabHost(rawHost)) return false;
    const host = rawHost.toLowerCase();
    const snapshot = this.#safeSnapshot();
    if (!snapshot.hosts.includes(host)) return false;
    const cached = this.#cache.get(host);
    if (cached !== undefined && cached.fingerprint === snapshot.fingerprint) {
      if (cached.rejected) return false;
      if (cached.result.ok && cached.until > this.#now()) {
        return cached.result.token === expectedToken;
      }
    }
    const refreshed = await this.readTokenDetailed(host, signal);
    return refreshed.ok && refreshed.token === expectedToken;
  }

  async listLoggedInHosts(signal: AbortSignal): Promise<readonly string[]> {
    signal.throwIfAborted();
    const snapshot = this.#safeSnapshot();
    if (snapshot.hosts.length === 0) return [];
    const checks = await Promise.all(
      snapshot.hosts.slice(0, GLAB_MAX_CONFIG_HOSTS).map(async (host) => {
        const result = await this.readTokenDetailed(host, signal);
        return result.ok ? host : null;
      })
    );
    return checks.filter((host): host is string => host !== null);
  }

  #safeSnapshot(): GlabConfigSnapshot {
    try {
      return this.#readConfigSnapshot();
    } catch {
      return { hosts: [], fingerprint: "" };
    }
  }

  #setCache(host: string, entry: CacheEntry): void {
    if (this.#cache.size >= MAXIMUM_CACHED_HOSTS && !this.#cache.has(host)) {
      const oldest = this.#cache.keys().next().value;
      if (oldest !== undefined) this.#cache.delete(oldest);
    }
    this.#cache.set(host, entry);
  }

  async #probeHost(host: string, signal: AbortSignal): Promise<GlabTokenResult> {
    const result = await this.#exec(
      this.#binary(),
      ["config", "get", "token", "--host", host],
      {
        env: sanitizedGlabEnvironment(this.#env),
        timeoutMs: COMMAND_TIMEOUT_MS,
        maximumOutputBytes: MAXIMUM_COMMAND_OUTPUT_BYTES,
        signal
      }
    );
    if (!result.ok) {
      return {
        ok: false,
        reason: result.code === "ENOENT"
          ? "glab-missing"
          : result.code !== undefined
            ? "no-token"
            : "glab-not-logged-in"
      };
    }
    const token = result.stdout.trim();
    if (token === "" || !/^[\x21-\x7e]{1,4096}$/u.test(token)) {
      return { ok: false, reason: "glab-not-logged-in" };
    }
    return { ok: true, token };
  }
}

export function createGlabCliTokenSource(options?: GlabCliTokenSourceOptions): GlabCliTokenSource {
  return new GlabCliTokenSource(options);
}

function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason instanceof Error ? signal.reason : new Error("Aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      }
    );
  });
}
