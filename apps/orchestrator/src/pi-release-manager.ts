import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, realpath, rename, rm } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { create } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import { PUBLISHED_PI_PACKAGE_NAME, PUBLISHED_PI_PACKAGE_ROOT, probePiExecutable, spawnPiProcess } from "@joko/adapter-pi";
import { CheckPiReleasesResponseSchema, PiReleasePhase, PiReleaseStateSchema } from "@joko/contracts";
import type { OperationalStore } from "@joko/store";
import { withCrossProcessFileLock } from "./cross-process-file-lock.js";
import { nodeExecutableEnvironment } from "./npm-runtime.js";
import { DefaultPiPackageAcquisition, isolatedProcessEnvironment, type PiPackageAcquisition } from "./resource-acquisition.js";

const SCOPE = "pi-release";
const INSTALLED_SCOPE = "pi-release-installed";
const SELECTED = "selected";
const ENTRY = join("dist", "cli.js");
const PUBLIC_REGISTRY = `https://registry.npmjs.org/${encodeURIComponent(PUBLISHED_PI_PACKAGE_NAME)}`;
const VERSION = /^(?:0|[1-9][0-9]{0,5})\.(?:0|[1-9][0-9]{0,5})\.(?:0|[1-9][0-9]{0,5})$/u;
const INSTALL_ID = /^release-[a-f0-9-]{36}$/u;

interface InstalledRelease {
  readonly version: string;
  readonly directory: string;
  readonly fingerprint: string;
}

interface PiReleaseManagerOptions {
  readonly home: string;
  readonly store: Pick<OperationalStore, "findSetting" | "setSetting" | "listSettings">;
  readonly externallyConfigured?: boolean;
  readonly bundledRoot?: string;
  readonly acquire?: PiPackageAcquisition;
  readonly fetch: (input: string, init?: RequestInit, assertBeforeDispatch?: () => void) => Promise<Response>;
  readonly verify?: (root: string, scratch: string, signal: AbortSignal) => Promise<void>;
}

export interface PiReleaseAuthority {
  readonly signal: AbortSignal;
  readonly assertCurrent: () => void;
}

export class PiReleaseManager {
  readonly #acquire: PiPackageAcquisition;
  readonly #bundledVersion: string;
  readonly currentPackageRoot: string | undefined;
  readonly #currentVersion: string;
  #installing: { version: string; phase: PiReleasePhase } | undefined;

  private constructor(private readonly options: PiReleaseManagerOptions, bundledVersion: string,
    current: { version: string; root: string } | undefined) {
    this.#acquire = options.acquire ?? new DefaultPiPackageAcquisition();
    this.#bundledVersion = bundledVersion;
    this.currentPackageRoot = current?.root;
    this.#currentVersion = options.externallyConfigured ? "" : current?.version ?? bundledVersion;
  }

  static async open(options: PiReleaseManagerOptions): Promise<PiReleaseManager> {
    const bundled = await packageVersion(options.bundledRoot ?? PUBLISHED_PI_PACKAGE_ROOT);
    const selected = options.store.findSetting<unknown>("service", SCOPE, SELECTED)?.value;
    const current = !options.externallyConfigured && validVersion(selected) && selected !== bundled
      ? await readInstalled(options, selected) : undefined;
    return new PiReleaseManager(options, bundled, current && { version: current.version, root: installRoot(options, current) });
  }

  async state() {
    const selected = this.options.store.findSetting<unknown>("service", SCOPE, SELECTED);
    const selectedVersion = validVersion(selected?.value) ? selected.value : this.#bundledVersion;
    const installedVersions = this.options.store.listSettings("service", INSTALLED_SCOPE)
      .filter(record => isInstalledRelease(record.value) && record.key === record.value.version)
      .map(record => record.key);
    const invalid = selected !== undefined && (!validVersion(selected.value) ||
      selectedVersion !== this.#bundledVersion && !await readInstalled(this.options, selectedVersion));
    return create(PiReleaseStateSchema, {
      bundledVersion: this.#bundledVersion,
      currentVersion: this.#currentVersion,
      selectedVersion,
      managedExternally: this.options.externallyConfigured,
      restartRequired: !this.options.externallyConfigured && !invalid && selectedVersion !== this.#currentVersion,
      selectionInvalid: !this.options.externallyConfigured && invalid,
      selectionRevision: selected?.revision ?? 0n,
      installedVersions: [this.#bundledVersion, ...installedVersions.filter(version => version !== this.#bundledVersion)].sort(newestFirst),
      phase: this.#installing?.phase,
      installingVersion: this.#installing?.version
    });
  }

  async check(authority: PiReleaseAuthority) {
    authority.assertCurrent();
    const deadline = AbortSignal.any([authority.signal, AbortSignal.timeout(12_000)]);
    const list = await this.#publishedMetadata(PUBLIC_REGISTRY, deadline, authority.assertCurrent);
    const publishedVersions = Object.keys(record(list["versions"]) ?? {}).filter(validVersion).sort(newestFirst).slice(0, 40);
    const latest = record(list["dist-tags"])?.["latest"];
    return create(CheckPiReleasesResponseSchema, {
      latestVersion: validVersion(latest) ? latest : publishedVersions[0] ?? "", publishedVersions
    });
  }

  async select(version: string, expectedRevision: bigint, authority: PiReleaseAuthority) {
    if (!validVersion(version)) throw new ConnectError("Choose an exact published Pi version.", Code.InvalidArgument);
    if (this.options.externallyConfigured) throw new ConnectError("The Pi executable is configured outside this service.", Code.FailedPrecondition);
    return withCrossProcessFileLock(join(this.options.home, "install.lock"), { label: "pi-release", waitMs: 0, signal: authority.signal,
      beforeAttempt: authority.assertCurrent }, async lock => {
      if (!lock.held) throw new ConnectError("A Pi installation is already in progress or its lock is unavailable.", Code.ResourceExhausted);
      authority.assertCurrent();
      const selected = this.options.store.findSetting<unknown>("service", SCOPE, SELECTED);
      const installed = version === this.#bundledVersion || !!await readInstalled(this.options, version);
      authority.assertCurrent();
      if (installed && version === (selected?.value ?? this.#bundledVersion)) return this.state();
      if ((selected?.revision ?? 0n) !== expectedRevision) throw new ConnectError("The selected Pi release changed. Refresh its state.", Code.Aborted);
      try {
        if (!installed) await this.#install(version, authority);
        authority.assertCurrent();
        this.options.store.setSetting("service", SCOPE, SELECTED, version);
      } finally { this.#installing = undefined; }
      return this.state();
    });
  }

  async #install(version: string, authority: PiReleaseAuthority): Promise<void> {
    const { home, store } = this.options;
    this.#installing = { version, phase: PiReleasePhase.DOWNLOADING };
    const published = await this.#publishedMetadata(`${PUBLIC_REGISTRY}/${version}`,
      AbortSignal.any([authority.signal, AbortSignal.timeout(12_000)]), authority.assertCurrent);
    if (published["version"] !== version || typeof record(published["dist"])?.["integrity"] !== "string") {
      throw new ConnectError("No matching published Pi release was found.", Code.NotFound);
    }
    const versions = join(home, "versions");
    await mkdir(versions, { recursive: true, mode: 0o700 });
    const scratch = await mkdtemp(join(home, "staging-"));
    const directory = `release-${randomUUID()}`;
    const destination = join(versions, directory);
    let moved = false;
    let recorded = false;
    try {
      authority.assertCurrent();
      const acquired = await this.#acquire.acquire({ source: { kind: "npm", packageName: PUBLISHED_PI_PACKAGE_NAME, versionSpec: version },
        destinationRoot: scratch, action: "install", signal: authority.signal });
      authority.assertCurrent();
      this.#installing = { version, phase: PiReleasePhase.VERIFYING };
      const source = await realpath(acquired.rootPath);
      const withinScratch = relative(await realpath(scratch), source);
      if (!withinScratch || withinScratch === ".." || withinScratch.startsWith(`..${sep}`) || isAbsolute(withinScratch)
        || acquired.version !== version) throw new Error("Npm did not install the requested Pi release in its owned directory.");
      const fingerprint = await packageFingerprint(source, version);
      await (this.options.verify ?? verifyCompatibility)(source, scratch, authority.signal);
      authority.assertCurrent();
      await rename(source, destination);
      moved = true;
      authority.assertCurrent();
      store.setSetting("service", INSTALLED_SCOPE, version, { version, directory, fingerprint } satisfies InstalledRelease);
      recorded = true;
    } finally {
      if (moved && !recorded) await rm(destination, { recursive: true, force: true }).catch(() => undefined);
      await rm(scratch, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  async #publishedMetadata(url: string, signal: AbortSignal, assertCurrent: () => void): Promise<Record<string, unknown>> {
    assertCurrent();
    const response = await this.options.fetch(url, { signal, redirect: "error", headers: { accept: "application/vnd.npm.install-v1+json" } }, assertCurrent);
    if (response.status === 404) throw new ConnectError("No matching published Pi release was found.", Code.NotFound);
    if (!response.ok) throw new ConnectError("The published Pi registry is unavailable.", Code.Unavailable);
    const metadata = record(await response.json());
    assertCurrent();
    if (metadata?.["name"] !== PUBLISHED_PI_PACKAGE_NAME) throw new ConnectError("The registry returned an invalid Pi release.", Code.Unavailable);
    return metadata;
  }
}

async function verifyCompatibility(root: string, scratch: string, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  const environment = nodeExecutableEnvironment(isolatedProcessEnvironment(scratch));
  for (const entry of [ENTRY, join("dist", "bundle", "cli.js")]) {
    await probePiExecutable({ command: process.execPath, commandArgs: [join(root, entry)], processFactory: spawnPiProcess,
      environment, startupTimeoutMs: 15_000 });
    signal.throwIfAborted();
  }
}

async function readInstalled(options: PiReleaseManagerOptions, version: string): Promise<InstalledRelease | undefined> {
  const installed = options.store.findSetting<unknown>("service", INSTALLED_SCOPE, version)?.value;
  if (!isInstalledRelease(installed) || installed.version !== version) return undefined;
  try {
    const root = installRoot(options, installed);
    const info = await lstat(root);
    return info.isDirectory() && !info.isSymbolicLink() && await packageFingerprint(root, version) === installed.fingerprint ? installed : undefined;
  } catch { return undefined; }
}

function installRoot(options: PiReleaseManagerOptions, installed: InstalledRelease): string {
  return join(options.home, "versions", installed.directory);
}

async function packageVersion(root: string): Promise<string> {
  const payload = await boundedFile(join(root, "package.json"), 64 * 1024);
  const manifest = record(JSON.parse(payload.toString("utf8")));
  if (manifest?.["name"] !== PUBLISHED_PI_PACKAGE_NAME || !validVersion(manifest["version"])) throw new Error("The Pi runtime manifest is invalid.");
  return manifest["version"];
}

async function packageFingerprint(root: string, version: string): Promise<string> {
  if (await packageVersion(root) !== version) throw new Error("The installed Pi release has a different version.");
  const [manifest, cli, bundle] = await Promise.all([boundedFile(join(root, "package.json"), 64 * 1024),
    boundedFile(join(root, ENTRY), 16 * 1024 * 1024), boundedFile(join(root, "dist", "bundle", "cli.js"), 16 * 1024 * 1024)]);
  return createHash("sha256").update(manifest).update("\0").update(cli).update("\0").update(bundle).digest("hex");
}

async function boundedFile(path: string, maximumBytes: number): Promise<Buffer> {
  const info = await lstat(path);
  if (!info.isFile() || info.isSymbolicLink() || info.size === 0 || info.size > maximumBytes) throw new Error("The Pi runtime file is invalid.");
  return readFile(path);
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function validVersion(value: unknown): value is string { return typeof value === "string" && VERSION.test(value); }

function isInstalledRelease(value: unknown): value is InstalledRelease {
  const data = record(value);
  return validVersion(data?.["version"]) && typeof data["directory"] === "string" && INSTALL_ID.test(data["directory"])
    && typeof data["fingerprint"] === "string" && /^[a-f0-9]{64}$/u.test(data["fingerprint"]);
}

function newestFirst(left: string, right: string): number {
  const [a, b, c] = left.split(".").map(Number);
  const [x, y, z] = right.split(".").map(Number);
  return x! - a! || y! - b! || z! - c!;
}
