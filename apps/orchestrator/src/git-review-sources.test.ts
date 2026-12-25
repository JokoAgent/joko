import { execFile, execFileSync, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { promisify } from "node:util";

import { create } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import * as contract from "@joko/contracts";
import { DEVICE_PEER_RUNTIME_EXECUTABLES, LocalDevicePeerFileTransport } from "@joko/device-peer";
import { RemoteSshError, type RemoteProcessHandle, type RemoteProcessStartRequest, type RemoteProcessTransportPort } from "@joko/remote-ssh";
import { afterEach, describe, expect, it } from "vitest";

import type { OrchestratorApplication } from "./application.js";
import { createConnectServices } from "./connect-services.js";
import { DevicePeerAuthorityError } from "./device-peer-owner.js";
import { RemoteExecutionUnavailableError, type RemoteExecutionRouter } from "./remote-execution-router.js";
import { RemoteWorkspaceService } from "./remote-workspace-service.js";
import { WorkspaceEntryMutationError, WorkspaceService } from "./workspace-service.js";

const execFileAsync = promisify(execFile);
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

class LocalRemoteProcess extends EventEmitter implements RemoteProcessHandle {
  readonly #child;
  readonly closed: Promise<void>;
  readonly stdin;
  readonly stdout;
  readonly stderr;

  constructor(request: RemoteProcessStartRequest) {
    super();
    this.#child = spawn(
      request.executable === DEVICE_PEER_RUNTIME_EXECUTABLES.node ? process.execPath : request.executable,
      [...request.args],
      { cwd: request.cwd, env: { ...process.env, ...request.env }, windowsHide: true, stdio: "pipe" }
    );
    this.stdin = this.#child.stdin;
    this.stdout = this.#child.stdout;
    this.stderr = this.#child.stderr;
    this.on("error", () => undefined);
    this.stdin.on("error", () => undefined);
    const abort = () => { this.kill(); };
    request.signal?.addEventListener("abort", abort, { once: true });
    this.#child.once("error", (error) => this.emit("error", error));
    this.closed = new Promise((done) => this.#child.once("close", (code, signal) => {
      request.signal?.removeEventListener("abort", abort);
      this.emit("exit", code, signal);
      done();
    }));
    if (request.signal?.aborted) abort();
  }

  get exitCode() { return this.#child.exitCode; }
  get signalCode() { return this.#child.signalCode; }
  kill(signal: NodeJS.Signals | number = "SIGTERM") { return this.#child.kill(signal); }
}

function runGitSync(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    windowsHide: true,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Review Test",
      GIT_AUTHOR_EMAIL: "review@joko.invalid",
      GIT_COMMITTER_NAME: "Review Test",
      GIT_COMMITTER_EMAIL: "review@joko.invalid"
    }
  }).trim();
}

async function createRepoWithStaleMainAndFeatureCommits() {
  const base = await mkdtemp(join(tmpdir(), "joko-review-sources-"));
  cleanups.push(async () => {
    if (!resolve(base).startsWith(resolve(tmpdir()) + sep)) throw new Error("Unsafe cleanup path.");
    await rm(base, { recursive: true, force: true });
  });

  const remoteBare = join(base, "origin.git");
  const work = join(base, "work");
  const other = join(base, "other");
  await mkdir(remoteBare, { recursive: true });
  await mkdir(work, { recursive: true });
  runGitSync(remoteBare, "init", "--bare", "-b", "main");

  runGitSync(work, "init", "-b", "main");
  runGitSync(work, "config", "core.autocrlf", "false");
  await writeFile(join(work, "README.md"), "base\n", "utf8");
  runGitSync(work, "add", "README.md");
  runGitSync(work, "commit", "-m", "Base commit");
  const baseOid = runGitSync(work, "rev-parse", "HEAD");
  runGitSync(work, "remote", "add", "origin", remoteBare);
  runGitSync(work, "push", "-u", "origin", "main");
  runGitSync(work, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");

  // Advance origin/main from another clone so local `main` becomes strictly behind `origin/main` (isStaleRisk = true).
  runGitSync(base, "clone", remoteBare, other);
  runGitSync(other, "config", "core.autocrlf", "false");
  await writeFile(join(other, "UPSTREAM.md"), "upstream change\n", "utf8");
  runGitSync(other, "add", "UPSTREAM.md");
  runGitSync(other, "commit", "-m", "Upstream main advance");
  const upstreamOid = runGitSync(other, "rev-parse", "HEAD");
  runGitSync(other, "push", "origin", "main");

  // Fetch in work without fast-forwarding local `main`.
  runGitSync(work, "fetch", "origin");

  // Create feature branch with 2 commits on top of local `main`.
  runGitSync(work, "checkout", "-b", "feature/review-sources");
  await writeFile(join(work, "feature-1.ts"), "export const a = 1;\n", "utf8");
  runGitSync(work, "add", "feature-1.ts");
  runGitSync(work, "commit", "-m", "First feature commit");
  const feat1Oid = runGitSync(work, "rev-parse", "HEAD");

  await writeFile(join(work, "feature-2.ts"), "export const b = 2;\n", "utf8");
  runGitSync(work, "add", "feature-2.ts");
  runGitSync(work, "commit", "-m", "Second feature commit");
  const feat2Oid = runGitSync(work, "rev-parse", "HEAD");

  return { base, work: await realpath(work), baseOid, upstreamOid, feat1Oid, feat2Oid };
}

function makeConnectApp(workspaces: WorkspaceService): OrchestratorApplication {
  const connection = {
    id: "conn-review-sources",
    name: "Review Sources Test",
    authKeyDigest: "digest",
    state: "active" as const,
    pairedAt: 1,
    revision: 1n
  };
  return {
    config: { publicOrigin: "https://orchestrator.example.test" },
    store: { findOperation: () => undefined, findSetting: () => undefined, listTargets: () => [] },
    connections: { authenticate: () => connection },
    artifacts: {},
    blobTransfers: {},
    artifactRepository: {},
    workspaces,
    workspaceChanges: {},
    sessionHost: {},
    scheduler: {},
    adapters: [],
    browserActivity: [],
    close: async () => undefined
  } as unknown as OrchestratorApplication;
}

describe("Git Review sources (D4-4A12)", () => {
  it.each([
    [new RemoteSshError("HOST_KEY_CHANGED", "private endpoint", false), Code.FailedPrecondition],
    [new RemoteSshError("OWNER_SCOPE_MISMATCH", "private endpoint", false), Code.Aborted],
    [new RemoteSshError("CONNECTION_FAILED", "private endpoint", true), Code.Unavailable],
    [new RemoteSshError("AUTHENTICATION_FAILED", "private endpoint", false), Code.PermissionDenied],
    [new RemoteExecutionUnavailableError("files"), Code.FailedPrecondition],
    [new DevicePeerAuthorityError("stale_authority", "private endpoint"), Code.Aborted],
    [new DevicePeerAuthorityError("access_revoked", "private endpoint"), Code.PermissionDenied],
    [new DevicePeerAuthorityError("route_unavailable", "private endpoint"), Code.Unavailable],
    [new WorkspaceEntryMutationError("private endpoint", "stale"), Code.Aborted],
    [new Error("[OWNER_SCOPE_MISMATCH] private endpoint"), Code.Internal]
  ] as const)("preserves typed remote Review failures without transport details (%s, %i)", async (failure, code) => {
    const workspaces = new WorkspaceService();
    cleanups.push(() => workspaces.close());
    workspaces.gitReviewSources = async () => { throw failure; };
    const services = createConnectServices(makeConnectApp(workspaces));
    const ctx = { requestHeader: new Headers({ authorization: "Bearer test" }), signal: new AbortController().signal };
    const response = services.workspace.getWorkspaceGitReviewSources(
      create(contract.GetWorkspaceGitReviewSourcesRequestSchema, { workspaceId: "ws-remote" }), ctx as never
    );
    await expect(response).rejects.toMatchObject({ code, message: expect.not.stringContaining("private endpoint") });
  });

  it("lists branch candidates with isStaleRisk, mergeBase..HEAD branch commits, recent commits, warnings, and Connect RPC round-trip", async () => {
    const repo = await createRepoWithStaleMainAndFeatureCommits();
    const workspaces = new WorkspaceService();
    cleanups.push(() => workspaces.close());
    await workspaces.register({ id: "ws-local", root: repo.work, displayName: "Local", trusted: true });

    const sources = await workspaces.gitReviewSources("ws-local");
    expect(sources.headOid).toBe(repo.feat2Oid);
    expect(sources.resolvedBaseRef).toBe("origin/main");
    expect(sources.resolvedBaseOid).toBe(repo.upstreamOid);
    expect(sources.mergeBaseOid).toBe(repo.baseOid);
    expect(sources.warning).toBeUndefined();

    // Local `main` is strictly behind `origin/main` so `isStaleRisk` MUST be true.
    const originMain = sources.branchCandidates.find((c) => c.ref === "origin/main");
    const localMain = sources.branchCandidates.find((c) => c.ref === "main");
    expect(originMain).toMatchObject({ ref: "origin/main", oid: repo.upstreamOid, kind: "remote-default", remote: "origin" });
    expect(originMain?.isStaleRisk).toBeUndefined();
    expect(localMain).toMatchObject({ ref: "main", oid: repo.baseOid, kind: "local", isStaleRisk: true });
    expect(sources.branchCandidates.some((c) => c.ref === "feature/review-sources")).toBe(false);

    // mergeBase..HEAD returns exact feature commits newest-first.
    expect(sources.branchCommits.map((c) => ({ oid: c.oid, shortOid: c.shortOid, title: c.title }))).toEqual([
      { oid: repo.feat2Oid, shortOid: repo.feat2Oid.slice(0, 7), title: "Second feature commit" },
      { oid: repo.feat1Oid, shortOid: repo.feat1Oid.slice(0, 7), title: "First feature commit" }
    ]);
    expect(sources.recentCommits.map((c) => c.oid)).toEqual([repo.feat2Oid, repo.feat1Oid, repo.baseOid]);

    // Missing requested base ref falls back safely with explicit warning.
    const fallback = await workspaces.gitReviewSources("ws-local", { baseRef: "nonexistent-branch", commitLimit: 1 });
    expect(fallback.resolvedBaseRef).toBe("origin/main");
    expect(fallback.branchBaseWarning).toEqual({
      kind: "requested_base_missing",
      requestedBaseRef: "nonexistent-branch",
      resolvedBaseRef: "origin/main"
    });
    expect(fallback.branchCommits).toHaveLength(1);
    expect(fallback.recentCommits).toHaveLength(1);

    // Connect RPC round-trip preserves candidates, isStaleRisk, branchCommits, recentCommits, and rejects invalid baseRef.
    const services = createConnectServices(makeConnectApp(workspaces));
    const ctx = { requestHeader: new Headers({ authorization: "Bearer test" }), signal: new AbortController().signal };
    const rpc = await services.workspace.getWorkspaceGitReviewSources(
      create(contract.GetWorkspaceGitReviewSourcesRequestSchema, { workspaceId: "ws-local" }),
      ctx as never
    );
    expect(rpc.sources?.resolvedBaseRef).toBe("origin/main");
    expect(rpc.sources?.branchCandidates?.find((c) => c.refName === "main")?.isStaleRisk).toBe(true);
    expect(rpc.sources?.branchCommits?.map((c) => c.oid)).toEqual([repo.feat2Oid, repo.feat1Oid]);
    expect(rpc.sources?.recentCommits?.map((c) => c.oid)).toEqual([repo.feat2Oid, repo.feat1Oid, repo.baseOid]);

    await expect(
      services.workspace.getWorkspaceGitReviewSources(
        create(contract.GetWorkspaceGitReviewSourcesRequestSchema, { workspaceId: "ws-local", baseRef: "--exec=bad" }),
        ctx as never
      )
    ).rejects.toMatchObject(new ConnectError("Branch base ref is invalid.", Code.InvalidArgument));

    // Unborn repo reports warning: "unborn" without throwing.
    const unbornDir = await mkdtemp(join(tmpdir(), "joko-review-unborn-"));
    cleanups.push(() => rm(unbornDir, { recursive: true, force: true }));
    await execFileAsync("git", ["init", "-b", "main"], { cwd: unbornDir, windowsHide: true });
    await workspaces.register({ id: "ws-unborn", root: await realpath(unbornDir), displayName: "Unborn", trusted: true });
    const unborn = await workspaces.gitReviewSources("ws-unborn");
    expect(unborn.warning).toBe("unborn");
    expect(unborn.branchCommits).toEqual([]);
    expect(unborn.recentCommits).toEqual([]);
  }, 60_000);

  it("supports remote workspace gitReviewSources with isStaleRisk, mergeBase..HEAD commits, and route revocation", async () => {
    const repo = await createRepoWithStaleMainAndFeatureCommits();
    const files = new LocalDevicePeerFileTransport();
    const handles = new Set<LocalRemoteProcess>();
    let retired = false;
    const processes: RemoteProcessTransportPort = {
      open: async (request) => {
        const child = new LocalRemoteProcess(request);
        handles.add(child);
        child.once("exit", () => handles.delete(child));
        return child;
      }
    };
    const binding = { kind: "ssh" as const, hostTargetId: "target", hostId: "host-a", workspaceRoot: repo.work };
    const assertCurrent = () => { if (retired) throw new Error("Route retired."); };
    const authority = () => ({
      kind: binding.kind,
      binding,
      executionIdentity: "ssh-host",
      authorityIdentity: "ssh-route-1",
      pathStyle: process.platform === "win32" ? "win32" as const : "posix" as const,
      files,
      processes,
      assertCurrent,
      assertFilesCurrent: assertCurrent,
      assertForwardingCurrent: () => undefined
    });
    const router = { workspace: async () => authority(), files: async () => authority() } as unknown as RemoteExecutionRouter;
    const remote = new RemoteWorkspaceService(router);
    const workspaces = new WorkspaceService({ remoteDelegate: remote });
    cleanups.push(async () => {
      await workspaces.close();
      for (const child of [...handles]) child.kill("SIGKILL");
      await Promise.all([...handles].map((child) => child.closed));
    });
    await workspaces.register({
      id: "ws-remote",
      root: repo.work,
      displayName: "Remote",
      trusted: true,
      remote: { targetId: "target", binding }
    });

    const remoteSources = await workspaces.gitReviewSources("ws-remote");
    expect(remoteSources.resolvedBaseRef).toBe("origin/main");
    expect(remoteSources.branchCandidates.find((c) => c.ref === "main")?.isStaleRisk).toBe(true);
    expect(remoteSources.branchCommits.map((c) => c.oid)).toEqual([repo.feat2Oid, repo.feat1Oid]);
    expect(remoteSources.recentCommits.map((c) => c.oid)).toEqual([repo.feat2Oid, repo.feat1Oid, repo.baseOid]);

    retired = true;
    await expect(workspaces.gitReviewSources("ws-remote")).rejects.toThrow("Route retired.");
  }, 60_000);
});
