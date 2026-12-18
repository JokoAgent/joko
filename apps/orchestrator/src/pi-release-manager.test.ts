import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPiAdapter, PUBLISHED_PI_PACKAGE_NAME } from "@joko/adapter-pi";
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { Code, ConnectError, type HandlerContext } from "@connectrpc/connect";
import { CheckPiReleasesRequestSchema, GetPiReleaseStateRequestSchema, GetPiReleaseStateResponseSchema, PiReleasePhase,
  PiReleaseStateSchema, SelectPiReleaseRequestSchema, SelectPiReleaseResponseSchema } from "@joko/contracts";
import { OperationalStore } from "@joko/store";
import { afterEach, expect, it, vi } from "vitest";
import type { ConnectionManager } from "./connection-manager.js";
import { createPiReleaseConnectService } from "./pi-release-connect-service.js";
import { PiReleaseManager } from "./pi-release-manager.js";
import type { PiPackageAcquisitionRequest } from "./resource-acquisition.js";

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });

it("keeps the first Pi release clients wire-compatible with both dedicated response types", () => {
  const original = create(PiReleaseStateSchema, {
    bundledVersion: "1.5.2", currentVersion: "1.5.2", selectedVersion: "1.5.1", installedVersions: ["1.5.1"],
    restartRequired: true, managedExternally: true, selectionInvalid: true, selectionRevision: 42n,
    phase: PiReleasePhase.VERIFYING, installingVersion: "1.5.0"
  });
  const originalBytes = toBinary(PiReleaseStateSchema, original);
  for (const schema of [GetPiReleaseStateResponseSchema, SelectPiReleaseResponseSchema]) {
    const bytes = toBinary(schema, create(schema, { ...original, $typeName: undefined }));
    expect(bytes).toEqual(originalBytes);
    expect(fromBinary(PiReleaseStateSchema, bytes)).toEqual(original);
  }
});

async function home() {
  const root = await mkdtemp(join(tmpdir(), "joko-pi-version-"));
  roots.push(root);
  return root;
}

function deferred() {
  let release = () => {};
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}

async function packageFixture({ source, destinationRoot }: PiPackageAcquisitionRequest) {
  if (source.kind !== "npm" || source.packageName !== PUBLISHED_PI_PACKAGE_NAME || !source.versionSpec) throw new Error("Wrong release.");
  const version = source.versionSpec, rootPath = join(destinationRoot, "package-payload");
  await mkdir(join(rootPath, "dist", "bundle"), { recursive: true });
  await writeFile(join(rootPath, "package.json"), JSON.stringify({ name: source.packageName, version }));
  await writeFile(join(rootPath, "dist", "cli.js"), `// ${version}\n`);
  await writeFile(join(rootPath, "dist", "bundle", "cli.js"), `// bundle ${version}\n`);
  return { rootPath, version };
}

const published = vi.fn(async (url: string) => {
  const version = url.split("/").at(-1);
  return Response.json({ name: PUBLISHED_PI_PACKAGE_NAME, version, dist: { integrity: "sha512-fixture" }, "dist-tags": { latest: "9.8.7" },
    versions: { "9.8.7": {}, "9.8.6": {}, "9.8.8-beta.1": {} } });
});

it("keeps the active version until restart and serializes selection, failed installs and rollback", async () => {
  const store = new OperationalStore(":memory:");
  const entered = deferred(), released = deferred();
  const acquire = vi.fn(packageFixture).mockImplementationOnce(async input => {
    entered.release(); await released.promise; return packageFixture(input);
  });
  const options = { home: await home(), store, acquire: { acquire }, fetch: published, verify: vi.fn(async () => {}) };
  const original = await PiReleaseManager.open(options);
  const authority = { signal: new AbortController().signal, assertCurrent: () => {} };
  const initial = await original.state();
  const pending = original.select("9.8.7", initial.selectionRevision, authority);
  try {
    await entered.promise;
    expect(await original.state()).toMatchObject({ currentVersion: initial.bundledVersion, phase: PiReleasePhase.DOWNLOADING, installingVersion: "9.8.7" });
    await expect(original.select("9.8.6", initial.selectionRevision, authority)).rejects.toMatchObject({ code: Code.ResourceExhausted });
    released.release();
    const staged = await pending;
    expect(staged).toMatchObject({ currentVersion: initial.bundledVersion, selectedVersion: "9.8.7", restartRequired: true });
    await expect(original.select("9.8.7", initial.selectionRevision, authority)).resolves.toEqual(staged);
    await expect(original.select("9.8.6", initial.selectionRevision, authority)).rejects.toMatchObject({ code: Code.Aborted });
    expect(acquire).toHaveBeenCalledOnce();
    const restarted = await PiReleaseManager.open(options);
    await expect(restarted.state()).resolves.toMatchObject({ currentVersion: "9.8.7", selectedVersion: "9.8.7", restartRequired: false });
    options.verify.mockRejectedValueOnce(new Error("incompatible"));
    await expect(restarted.select("9.8.6", staged.selectionRevision, authority)).rejects.toThrow("incompatible");
    expect(await restarted.state()).toMatchObject({ currentVersion: "9.8.7", selectedVersion: "9.8.7", selectionRevision: staged.selectionRevision });
    await writeFile(join(restarted.currentPackageRoot!, "dist", "cli.js"), "// replaced\n");
    await expect((await PiReleaseManager.open(options)).state()).resolves.toMatchObject({ currentVersion: initial.bundledVersion, selectionInvalid: true });
    await expect(restarted.select(initial.bundledVersion, staged.selectionRevision, authority)).resolves.toMatchObject({
      currentVersion: "9.8.7", selectedVersion: initial.bundledVersion, restartRequired: true, selectionInvalid: false
    });
    await expect((await PiReleaseManager.open(options)).state()).resolves.toMatchObject({ currentVersion: initial.bundledVersion, restartRequired: false });
    const external = await PiReleaseManager.open({ ...options, externallyConfigured: true });
    await expect(external.select("9.8.7", 0n, authority)).rejects.toMatchObject({ code: Code.FailedPrecondition });
  } finally { released.release(); await pending.catch(() => undefined); store.close(); }
});

it("accepts only authenticated paired clients and abandons the original installation when its permission retires", async () => {
  const store = new OperationalStore(":memory:");
  const device = (id: string, kind: "mobile" | "service") => store.createConnection({ id, deviceId: `${id}-device`, authKeyDigest: id,
    name: id, device: { defaultName: id, kind } });
  const phone = device("phone", "mobile"), worker = device("worker", "service");
  const entered = deferred(), released = deferred();
  const listeners = new Set<() => void>();
  const connections = {
    authenticate: (header?: string) => {
      if (header === "Bearer phone") return phone;
      if (header === "Bearer worker") return worker;
      throw new ConnectError("Missing pairing.", Code.Unauthenticated);
    },
    fence: () => {},
    onRevoked: (_id: string, listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; }
  } as unknown as ConnectionManager;
  const manager = await PiReleaseManager.open({ home: await home(), store, fetch: published, acquire: { acquire: async input => {
    entered.release(); await released.promise; return packageFixture(input);
  } }, verify: async () => {} });
  const service = createPiReleaseConnectService({ piReleases: manager, store, connections });
  const context = (owner?: string) => ({ requestHeader: new Headers(owner ? { authorization: `Bearer ${owner}` } : {}), signal: new AbortController().signal }) as HandlerContext;
  try {
    await expect(service.getPiReleaseState(create(GetPiReleaseStateRequestSchema), context())).rejects.toMatchObject({ code: Code.Unauthenticated });
    await expect(service.getPiReleaseState(create(GetPiReleaseStateRequestSchema), context("worker"))).rejects.toMatchObject({ code: Code.PermissionDenied });
    await expect(service.getPiReleaseState(create(GetPiReleaseStateRequestSchema, { targetDeviceId: "another-desktop" }), context("phone")))
      .rejects.toMatchObject({ code: Code.NotFound });
    await expect(service.checkPiReleases(create(CheckPiReleasesRequestSchema), context("phone"))).resolves.toMatchObject({
      latestVersion: "9.8.7", publishedVersions: ["9.8.7", "9.8.6"]
    });
    const pending = service.selectPiRelease(create(SelectPiReleaseRequestSchema, { version: "9.8.7" }), context("phone"));
    await entered.promise;
    for (const revoke of listeners) revoke();
    released.release();
    await expect(pending).rejects.toMatchObject({ code: Code.Canceled });
    const unchanged = await manager.state();
    expect(unchanged).toMatchObject({ selectedVersion: unchanged.bundledVersion, selectionRevision: 0n, phase: PiReleasePhase.UNSPECIFIED });
    expect(listeners.size).toBe(0);
  } finally { released.release(); store.close(); }
});

it.runIf(process.env.JOKO_TEST_PUBLISHED_PI_RELEASE === "1")("uses the exact published runtime after a managed restart", async () => {
  const store = new OperationalStore(":memory:");
  const root = await home();
  const options = { home: join(root, "managed"), store, fetch };
  const before = await PiReleaseManager.open(options);
  const signal = AbortSignal.timeout(155_000);
  const current = await before.state();
  const version = "1.5.1";
  const makeAdapter = async (label: string, publishedPiRoot?: string) => {
    const agentHome = join(root, label);
    await mkdir(agentHome);
    return createPiAdapter({ agentHome, sessionRoot: agentHome, externalSessionRoots: [], publishedPiRoot });
  };
  const original = await makeAdapter("original", before.currentPackageRoot);
  try {
    expect((await original.describe()).version).toBe(current.bundledVersion);
    await expect(before.select(version, current.selectionRevision, { signal, assertCurrent: () => signal.throwIfAborted() })).resolves.toMatchObject({
      currentVersion: current.bundledVersion, selectedVersion: version, restartRequired: true
    });
    expect((await original.describe()).version).toBe(current.bundledVersion);
    const restarted = await PiReleaseManager.open(options);
    const next = await makeAdapter("restarted", restarted.currentPackageRoot);
    try { expect((await next.describe()).version).toBe(version); } finally { await next.dispose(); }
  } finally { await original.dispose(); store.close(); }
}, 180_000);
