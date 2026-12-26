import { describe, expect, it, vi } from "vitest";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { constants as fileConstants } from "node:fs";
import { lstat, mkdir, mkdtemp, open, readFile, readlink, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, posix, win32 } from "node:path";
import { Script, runInNewContext } from "node:vm";

import {
  RemoteGitCheckoutError,
  RemoteGitCheckoutService,
  type RemoteGitCheckoutAuthority,
  type RemoteGitCheckoutExecutionOptions,
  type RemoteGitCheckoutLease,
  type RemoteGitCheckoutPlan
} from "./remote-git-checkout.js";
import type { RemoteSshExecutionResult } from "./types.js";

const head = "a".repeat(40);
const snapshot = `sha256:${"c".repeat(64)}`;
const authority: RemoteGitCheckoutAuthority = {
  targetId: "target-a",
  binding: { kind: "ssh", hostTargetId: "host-target-a", hostId: "host-a", workspaceRoot: "/srv/project" },
  executionIdentity: `sha256:${"b".repeat(64)}`,
  targetRevision: "12"
};

function reply(value: unknown): RemoteSshExecutionResult {
  return { stdout: JSON.stringify({ format: 1, ...value as object }), stderr: "", exitCode: 0, outputCapped: false };
}

function operation(request: RemoteGitCheckoutExecutionOptions): { operation: string; data: unknown } {
  return JSON.parse(request.input ?? "") as { operation: string; data: unknown };
}

function ownedLease(plan: RemoteGitCheckoutPlan): RemoteGitCheckoutLease {
  return {
    id: plan.leaseId, sessionId: plan.sessionId, path: plan.path,
    repositoryRoot: plan.repositoryRoot, branch: plan.branch,
    source: { ref: head, commit: head, refreshed: false, strategy: "explicit" },
    acquiredAt: 1_000, remote: plan.remote
  };
}

describe("remote Git checkout authority", () => {
  it("accepts the bounded structured execution identity persisted by the current remote authority", async () => {
    const structuredAuthority: RemoteGitCheckoutAuthority = {
      ...authority,
      executionIdentity: JSON.stringify({
        kind: "ssh",
        hostTargetId: "host-target-a",
        hostId: "host-a",
        ownerId: "owner-a",
        hostname: "fixture.invalid",
        port: 22,
        user: "fixture",
        algorithm: "ssh-ed25519",
        fingerprint: `SHA256:${"b".repeat(300)}`
      })
    };
    const execute = vi.fn(async (): Promise<RemoteSshExecutionResult> => reply({
      status: "source", repositoryRoot: "/srv/project", sourceCommit: head, sourceSnapshot: snapshot
    }));
    const service = new RemoteGitCheckoutService({
      storageRoot: "/srv/joko/worktrees", nodeExecutable: "/opt/joko/node/bin/node", pathStyle: "posix", execute,
      assertCurrent: () => undefined
    });

    await expect(service.plan({
      sessionId: "child", sourceSessionId: "parent", workspaceId: "workspace-child",
      sourceCwd: "/srv/project", authority: structuredAuthority
    })).resolves.toMatchObject({ authority: structuredAuthority });
    expect(structuredAuthority.executionIdentity.length).toBeGreaterThan(256);
    await expect(service.plan({
      sessionId: "child-2", sourceSessionId: "parent", workspaceId: "workspace-child-2",
      sourceCwd: "/srv/project", authority: { ...structuredAuthority, executionIdentity: "x".repeat(4_097) }
    })).rejects.toMatchObject({ code: "INVALID_ARGUMENT", stateMayHaveChanged: false });
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("uses native Win32 paths and structured Node argv for a Device peer checkout", async () => {
    const peerAuthority: RemoteGitCheckoutAuthority = {
      targetId: "target-win",
      binding: {
        kind: "device_peer",
        controllerDeviceId: "controller-a",
        targetDeviceId: "desktop-win",
        workspaceRoot: "C:\\work\\project"
      },
      executionIdentity: "device-peer:desktop-win",
      targetRevision: "3"
    };
    let helperError: unknown;
    const execute = vi.fn(async (request: RemoteGitCheckoutExecutionOptions): Promise<RemoteSshExecutionResult> => {
      expect(request).toMatchObject({
        executable: "joko-runtime:node",
        args: ["-e", expect.any(String)]
      });
      expect(JSON.parse(request.input ?? "")).toMatchObject({ pathStyle: "win32" });
      try { return runWin32RemoteHelperProbe(request); }
      catch (error) {
        helperError = error;
        return reply({ status: "source", repositoryRoot: "C:\\work\\project", sourceCommit: head, sourceSnapshot: snapshot });
      }
    });
    const service = new RemoteGitCheckoutService({
      storageRoot: "C:\\Joko\\runtime\\worktrees",
      nodeExecutable: "joko-runtime:node",
      pathStyle: "win32",
      execute,
      assertCurrent: () => undefined
    });

    const plan = await service.plan({
      sessionId: "child-win",
      sourceSessionId: "parent-win",
      workspaceId: "workspace-win",
      sourceCwd: "C:\\work\\project",
      authority: peerAuthority
    });

    expect(plan.path).toBe(`C:\\Joko\\runtime\\worktrees\\checkouts\\${plan.leaseId}`);
    expect(plan.remote).toMatchObject({ binding: peerAuthority.binding });
    expect(helperError).toBeUndefined();
  });

  it("plans an exact checkout before mutation and recovers a lost derive acknowledgement by inspecting the same lease", async () => {
    let durable: RemoteGitCheckoutLease | undefined;
    let loseAcknowledgement = true;
    const execute = vi.fn(async (request: RemoteGitCheckoutExecutionOptions): Promise<RemoteSshExecutionResult> => {
      const call = operation(request);
      if (call.operation === "probe") return reply({ status: "source", repositoryRoot: "/srv/project", sourceCommit: head, sourceSnapshot: snapshot });
      if (call.operation === "derive") {
        durable = ownedLease(call.data as RemoteGitCheckoutPlan);
        if (loseAcknowledgement) throw new Error("transport closed after remote manifest commit");
        return reply({ status: "active", lease: durable });
      }
      if (call.operation === "inspect") return reply(durable === undefined
        ? { status: "absent" } : { status: "active", lease: durable });
      if (call.operation === "assert") return reply({ status: "active", lease: durable });
      return reply({ status: "preserved" });
    });
    const assertCurrent = vi.fn();
    const service = new RemoteGitCheckoutService({
      storageRoot: "/srv/joko/worktrees", nodeExecutable: "/opt/joko/node/bin/node", pathStyle: "posix", execute, assertCurrent
    });
    const plan = await service.plan({
      sessionId: "child", sourceSessionId: "parent", workspaceId: "workspace-child",
      sourceCwd: "/srv/project/subdir", authority
    });
    expect(plan).toMatchObject({
      workspaceId: "workspace-child", repositoryRoot: "/srv/project", sourceCommit: head,
      sourceRef: head, sourceSnapshot: snapshot, sourceStrategy: "explicit", sourceRefreshed: false,
      remote: { binding: authority.binding, executionIdentity: `sha256:${"b".repeat(64)}` }
    });
    expect(plan.path).toBe(`/srv/joko/worktrees/checkouts/${plan.leaseId}`);
    expect(execute.mock.calls.map(([request]) => operation(request).operation)).toEqual(["probe"]);

    await expect(service.derive(plan)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN", stateMayHaveChanged: true });
    expect(await service.inspectExact(plan)).toEqual({ status: "active", lease: durable });
    await service.assertExact(durable!);
    expect(await service.releaseExact(durable!)).toBe("preserved");
    expect(execute.mock.calls.map(([request]) => operation(request).operation))
      .toEqual(["probe", "derive", "inspect", "assert", "release"]);
    expect(assertCurrent).toHaveBeenCalledTimes(9);
    expect(() => new Script(extractRemoteHelper(execute.mock.calls[0]![0]))).not.toThrow();
    loseAcknowledgement = false;
  });

  it("rejects a changed owner or returned manifest without adopting an unverified lease", async () => {
    let changedField: "manifestId" | "executionIdentity" = "manifestId";
    const execute = vi.fn(async (request: RemoteGitCheckoutExecutionOptions): Promise<RemoteSshExecutionResult> => {
      const call = operation(request);
      if (call.operation === "probe") return reply({ status: "source", repositoryRoot: "/srv/project", sourceCommit: head, sourceSnapshot: snapshot });
      const lease = ownedLease(call.data as RemoteGitCheckoutPlan);
      return reply({ status: "active", lease: {
        ...lease, remote: { ...lease.remote, [changedField]: changedField === "manifestId"
          ? "11111111-1111-4111-8111-111111111111" : "changed-execution" }
      } });
    });
    const service = new RemoteGitCheckoutService({
      storageRoot: "/srv/joko/worktrees", nodeExecutable: "/opt/joko/node/bin/node", pathStyle: "posix", execute,
      assertCurrent: () => undefined
    });
    const plan = await service.plan({
      sessionId: "child", sourceSessionId: "parent", workspaceId: "workspace-child",
      sourceCwd: "/srv/project", authority
    });
    await expect(service.derive(plan)).rejects.toMatchObject({ code: "LEASE_CONFLICT" });
    changedField = "executionIdentity";
    await expect(service.derive(plan)).rejects.toMatchObject({ code: "LEASE_CONFLICT" });
    await expect(service.plan({
      sessionId: "child2", sourceSessionId: "child", workspaceId: "workspace-2",
      sourceCwd: plan.path, sourceLease: {
        ...ownedLease(plan), remote: { ...plan.remote, executionIdentity: "other" }
      },
      authority
    })).rejects.toBeInstanceOf(RemoteGitCheckoutError);
  });

  it("fences remote effects on authority loss and distinguishes SSH unavailability from lease mismatch", async () => {
    let current = true;
    const execute = vi.fn(async (request: RemoteGitCheckoutExecutionOptions): Promise<RemoteSshExecutionResult> => {
      if (operation(request).operation === "probe") return reply({ status: "source", repositoryRoot: "/srv/project", sourceCommit: head, sourceSnapshot: snapshot });
      throw new Error("SSH disconnected");
    });
    const service = new RemoteGitCheckoutService({
      storageRoot: "/srv/joko/worktrees", nodeExecutable: "/opt/joko/node/bin/node", pathStyle: "posix", execute,
      assertCurrent: () => { if (!current) throw new Error("host changed"); }
    });
    const plan = await service.plan({
      sessionId: "child", sourceSessionId: "parent", workspaceId: "workspace-child",
      sourceCwd: "/srv/project", authority
    });
    await expect(service.inspectExact(plan)).rejects.toMatchObject({ code: "UNAVAILABLE" });
    current = false;
    await expect(service.derive(plan)).rejects.toMatchObject({ code: "AUTHORITY_CHANGED", stateMayHaveChanged: false });
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it("reports a non-Git source separately from unsafe source state", async () => {
    let sourceCode = "NOT_GIT_REPOSITORY";
    const service = new RemoteGitCheckoutService({
      storageRoot: "/srv/joko/worktrees", nodeExecutable: "/opt/joko/node/bin/node", pathStyle: "posix",
      execute: async () => reply({ status: "error", code: sourceCode, stateMayHaveChanged: false }),
      assertCurrent: () => undefined
    });
    const input = {
      sessionId: "child", sourceSessionId: "parent", workspaceId: "workspace-child",
      sourceCwd: "/srv/plain", authority
    };
    await expect(service.plan(input)).rejects.toMatchObject({ code: "NOT_GIT_REPOSITORY" });
    sourceCode = "SOURCE_UNSAFE";
    await expect(service.plan(input)).rejects.toMatchObject({ code: "SOURCE_UNSAFE" });
  });

  it("keeps the read-only source snapshot in the durable plan and refuses a changed source before checkout", async () => {
    let currentSnapshot = snapshot;
    let checkoutEffects = 0;
    const execute = vi.fn(async (request: RemoteGitCheckoutExecutionOptions): Promise<RemoteSshExecutionResult> => {
      const call = operation(request);
      if (call.operation === "probe") return reply({
        status: "source", repositoryRoot: "/srv/project", sourceCommit: head,
        sourceSnapshot: currentSnapshot
      });
      if (call.operation === "derive") {
        const planned = call.data as RemoteGitCheckoutPlan;
        if (planned.sourceSnapshot !== currentSnapshot) return reply({
          status: "error", code: "SOURCE_CHANGED", stateMayHaveChanged: false
        });
        checkoutEffects += 1;
        return reply({ status: "active", lease: ownedLease(planned) });
      }
      throw new Error("Unexpected checkout operation.");
    });
    const service = new RemoteGitCheckoutService({
      storageRoot: "/srv/joko/worktrees", nodeExecutable: "/opt/joko/node/bin/node", pathStyle: "posix", execute,
      assertCurrent: () => undefined
    });
    const plan = await service.plan({
      sessionId: "child", sourceSessionId: "parent", workspaceId: "workspace-child",
      sourceCwd: "/srv/project", authority
    });
    expect(plan.sourceSnapshot).toBe(snapshot);
    currentSnapshot = `sha256:${"d".repeat(64)}`;
    await expect(service.derive(plan)).rejects.toMatchObject({
      code: "SOURCE_CHANGED", stateMayHaveChanged: false
    });
    expect(checkoutEffects).toBe(0);
    await expect(service.derive({ ...plan, sourceSnapshot: "invalid" })).rejects.toMatchObject({
      code: "INVALID_ARGUMENT", stateMayHaveChanged: false
    });
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it("detects a dirty tracked-file change in the remote helper before any checkout effect", async () => {
    let tracked = Buffer.from("planned working content", "utf8");
    const gitCalls: string[][] = [];
    const execute = async (request: RemoteGitCheckoutExecutionOptions): Promise<RemoteSshExecutionResult> =>
      runRemoteHelper(request, tracked, gitCalls);
    const service = new RemoteGitCheckoutService({
      storageRoot: "/srv/joko/worktrees", nodeExecutable: "/opt/joko/node/bin/node", pathStyle: "posix", execute,
      assertCurrent: () => undefined
    });
    const plan = await service.plan({
      sessionId: "child", sourceSessionId: "parent", workspaceId: "workspace-child",
      sourceCwd: "/srv/project", authority
    });
    expect(plan.sourceSnapshot).toMatch(/^sha256:[a-f0-9]{64}$/u);
    expect(JSON.stringify(plan)).not.toContain("planned working content");
    expect(gitCalls.some((args) => args[0] === "stash" || args[0] === "worktree")).toBe(false);
    tracked = Buffer.from("changed working content", "utf8");
    await expect(service.derive(plan)).rejects.toMatchObject({
      code: "SOURCE_CHANGED", stateMayHaveChanged: false
    });
    expect(gitCalls.some((args) => args[0] === "stash" || args[0] === "worktree" && args[1] === "add")).toBe(false);
  });

  it("retains an uncertain pending checkout when exact cleanup cannot prove it is clean", async () => {
    let planned: RemoteGitCheckoutPlan | undefined;
    const execute = vi.fn(async (request: RemoteGitCheckoutExecutionOptions): Promise<RemoteSshExecutionResult> => {
      const call = operation(request);
      if (call.operation === "probe") return reply({ status: "source", repositoryRoot: "/srv/project", sourceCommit: head, sourceSnapshot: snapshot });
      if (call.operation === "derive") { planned = call.data as RemoteGitCheckoutPlan; throw new Error("lost effect receipt"); }
      if (call.operation === "inspect") return reply({ status: "pending" });
      if (call.operation === "cleanup") {
        expect(call.data).toEqual(planned);
        return reply({ status: "preserved" });
      }
      throw new Error("unexpected operation");
    });
    const service = new RemoteGitCheckoutService({
      storageRoot: "/srv/joko/worktrees", nodeExecutable: "/opt/joko/node/bin/node", pathStyle: "posix", execute,
      assertCurrent: () => undefined
    });
    const plan = await service.plan({
      sessionId: "child", sourceSessionId: "parent", workspaceId: "workspace-child",
      sourceCwd: "/srv/project", authority
    });
    await expect(service.derive(plan)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
    expect(await service.inspectExact(plan)).toEqual({ status: "pending" });
    expect(await service.cleanupPending(plan)).toBe("preserved");
  });

  it.each(["preparing", "active", "tracked keep"] as const)(
    "preserves a %s remote checkout when an empty Git status is not removal evidence",
    { timeout: 60_000 }, async phase => {
      const root = await realpath(await mkdtemp(join(tmpdir(), "joko-remote-preserve-")));
      const repositoryRoot = join(root, "project");
      const storageRoot = join(root, "worktrees");
      const git = (args: readonly string[], cwd = repositoryRoot) => execFileSync("git", args, {
        cwd, encoding: "utf8", windowsHide: true, timeout: 30_000
      });
      try {
        await mkdir(repositoryRoot);
        git(["init", "--initial-branch=main"]);
        git(["config", "user.name", "Joko Fixture"]);
        git(["config", "user.email", "fixture@example.invalid"]);
        await writeFile(join(repositoryRoot, "tracked.txt"), "initial\n");
        if (phase === "tracked keep") await writeFile(join(repositoryRoot, ".worktree-keep"), "retain\n");
        git(["add", "."]);
        git(["commit", "-m", "initial"]);
        const good = git(["rev-parse", "HEAD"]).trim();
        git(["commit", "--allow-empty", "-m", "intermediate"]);
        git(["commit", "--allow-empty", "-m", "bad"]);
        if (phase === "preparing") {
          const hooks = join(root, "hooks");
          await mkdir(hooks);
          await writeFile(join(hooks, "post-checkout"), "#!/bin/sh\nprintf interrupted > late.txt\n", { mode: 0o755 });
          git(["config", "core.hooksPath", hooks]);
        }
        const service = await localRemoteCheckoutService(storageRoot);
        const plan = await service.plan({
          sessionId: "child", sourceSessionId: "parent", workspaceId: "workspace-child", sourceCwd: repositoryRoot,
          authority: { ...authority, binding: { ...authority.binding, workspaceRoot: repositoryRoot } }
        });
        let lease: RemoteGitCheckoutLease | undefined;
        if (phase === "preparing") {
          await expect(service.derive(plan)).rejects.toMatchObject({ code: "SOURCE_CHANGED", stateMayHaveChanged: true });
          git(["config", "--unset", "core.hooksPath"]);
          expect(await readFile(join(plan.path, "late.txt"), "utf8")).toBe("interrupted");
          await rm(join(plan.path, "late.txt"));
        } else {
          lease = await service.derive(plan);
        }

        const manifestPath = join(storageRoot, "leases", plan.leaseId + ".json");
        const manifest = await readFile(manifestPath);
        // Run the real native Git/Node path with an SSH binding on Windows too.
        expect(plan.authority.binding.kind).toBe("ssh");
        const persisted = JSON.parse(manifest.toString("utf8")) as { pendingWriter?: unknown };
        if (phase === "preparing" && (process.platform === "linux" || process.platform === "darwin")) {
          expect(persisted.pendingWriter).toMatchObject({ nonce: expect.any(String) });
        } else {
          expect(persisted).not.toHaveProperty("pendingWriter");
        }
        const recovered = await localRemoteCheckoutService(storageRoot);
        const retire = () => lease === undefined ? recovered.cleanupPending(plan) : recovered.releaseExact(lease);
        const assertRetained = async () => {
          expect(git(["status", "--porcelain=v2", "-z", "--untracked-files=all", "--ignored=matching"], plan.path)).toBe("");
          await expect(retire()).resolves.toBe("preserved");
          expect(await readFile(manifestPath)).toEqual(manifest);
          await expect(recovered.inspectExact(plan)).resolves.toEqual(lease === undefined
            ? { status: "pending" } : { status: "active", lease });
          expect(git(["branch", "--show-current"], plan.path).trim()).toBe(plan.branch);
        };
        if (phase === "tracked keep") {
          await assertRetained();
          expect(git(["ls-files", ".worktree-keep"], plan.path).trim()).toBe(".worktree-keep");
          return;
        }

        const file = join(plan.path, "tracked.txt");
        const original = await readFile(file);
        for (const flag of ["assume-unchanged", "skip-worktree"]) {
          git(["update-index", "--" + flag, "tracked.txt"], plan.path);
          await writeFile(file, "hidden edit\n");
          await assertRetained();
          expect(await readFile(file, "utf8")).toBe("hidden edit\n");
          await writeFile(file, original);
          git(["update-index", "--no-" + flag, "tracked.txt"], plan.path);
        }
        const lock = join(git(["rev-parse", "--absolute-git-dir"], plan.path).trim(), "HEAD.lock");
        await writeFile(lock, "pending", { flag: "wx" });
        await assertRetained();
        expect(await readFile(lock, "utf8")).toBe("pending");
        await rm(lock);

        git(["bisect", "start", "--no-checkout", "HEAD", good], plan.path);
        const log = git(["bisect", "log"], plan.path);
        await assertRetained();
        expect(git(["bisect", "log"], plan.path)).toBe(log);
        git(["bisect", "reset"], plan.path);

        await expect(retire()).resolves.toBe("released");
        await expect(recovered.inspectExact(plan)).resolves.toEqual({ status: "released" });
        await expect(readFile(file)).rejects.toMatchObject({ code: "ENOENT" });
        expect(git(["show-ref", "--verify", "--hash", "refs/heads/" + plan.branch]).trim()).toBe(plan.sourceCommit);
      } finally {
        await rm(root, { recursive: true, force: true, maxRetries: 3 });
      }
    }
  );

  it.skipIf(process.platform !== "linux" && process.platform !== "darwin")(
    "keeps SSH cleanup pending while Git still owns the preparing checkout after helper exit",
    { timeout: 60_000 }, async () => {
      const root = await realpath(await mkdtemp(join(tmpdir(), "joko-remote-writer-")));
      const repositoryRoot = join(root, "project");
      const storageRoot = join(root, "worktrees");
      const hooks = join(root, "hooks");
      const git = (args: readonly string[]) => execFileSync("git", args, {
        cwd: repositoryRoot, encoding: "utf8", timeout: 30_000
      });
      const helpers: ChildProcess[] = [];
      try {
        await mkdir(repositoryRoot);
        git(["init", "--initial-branch=main"]);
        git(["-c", "user.name=Joko Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-m", "initial"]);
        await mkdir(hooks);
        // The real worktree add -b prepares the branch before registering the new checkout.
        await writeFile(join(hooks, "reference-transaction"), [
          "#!/bin/sh",
          '[ "$1" = prepared ] && grep -q " refs/heads/joko/remote-" || exit 0',
          'd=$(dirname "$0")',
          'echo ready > "$d/entered"',
          "i=0",
          'while [ -d "$d" ] && [ ! -f "$d/leave" ]; do',
          "  i=$((i + 1)); [ \"$i\" -lt 900 ] || exit 1; sleep 0.02",
          "done",
          "exit 1", ""
        ].join("\n"), { mode: 0o755 });
        git(["config", "core.hooksPath", hooks]);
        const recovered = await localRemoteCheckoutService(storageRoot);
        const plan = await recovered.plan({
          sessionId: "child", sourceSessionId: "parent", workspaceId: "workspace-child", sourceCwd: repositoryRoot,
          authority: { ...authority, binding: { ...authority.binding, workspaceRoot: repositoryRoot } }
        });
        const creator = new RemoteGitCheckoutService({
          storageRoot, nodeExecutable: await realpath(process.execPath), pathStyle: "posix",
          assertCurrent: () => undefined,
          execute: request => new Promise<RemoteSshExecutionResult>((_, reject) => {
            const helper = spawn(request.executable, request.args, { stdio: ["pipe", "ignore", "ignore"] });
            helpers.push(helper);
            helper.once("error", reject);
            helper.once("exit", () => reject(new Error("helper disconnected")));
            helper.stdin.once("error", reject);
            helper.stdin.end(request.input);
          })
        });
        const interrupted = creator.derive(plan).catch((error: unknown) => error);
        await vi.waitFor(async () => expect(await readFile(join(hooks, "entered"), "utf8")).toBe("ready\n"), { timeout: 10_000 });
        const manifestPath = join(storageRoot, "leases", plan.leaseId + ".json");
        const manifest = await readFile(manifestPath, "utf8");
        const record = JSON.parse(manifest) as { phase: string; pendingWriter: { nonce: string } };
        expect(record.phase).toBe("preparing");
        await expect(lstat(plan.path)).rejects.toMatchObject({ code: "ENOENT" });
        expect(git(["worktree", "list", "--porcelain", "-z"])).not.toContain(plan.leaseId);
        const assertPending = async () => {
          const before = await readFile(manifestPath, "utf8");
          await expect(recovered.cleanupPending(plan)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN", stateMayHaveChanged: true });
          expect(await readFile(manifestPath, "utf8")).toBe(before);
          await expect(recovered.inspectExact(plan)).resolves.toEqual({ status: "pending" });
        };
        await assertPending();
        const helper = helpers[0]!;
        expect(helper.kill("SIGKILL")).toBe(true);
        await expect(interrupted).resolves.toMatchObject({ code: "OUTCOME_UNKNOWN" });
        expect(helper.signalCode).toBe("SIGKILL");
        const fifo = join(storageRoot, "leases", plan.leaseId + "." + plan.manifestId + "." + record.pendingWriter.nonce + ".fifo");
        const probeReader = async () => {
          const fd = await open(fifo, fileConstants.O_WRONLY | fileConstants.O_NONBLOCK | fileConstants.O_NOFOLLOW);
          await fd.close();
        };
        // Only Git and its descendants can still hold the inherited descriptor.
        await expect(probeReader()).resolves.toBeUndefined();
        await assertPending();
        await writeFile(join(hooks, "leave"), "abort branch transaction");
        await vi.waitFor(async () => {
          await expect(probeReader()).rejects.toMatchObject({ code: "ENXIO" });
        }, { timeout: 10_000 });

        await writeFile(manifestPath, JSON.stringify({ ...record, pendingWriter: undefined }));
        await assertPending(); // A legacy manifest does not prove process exit.
        await writeFile(manifestPath, manifest);
        const original = fifo + ".original";
        await rename(fifo, original);
        await assertPending();
        await writeFile(fifo, "unrelated user content");
        await assertPending();
        expect(await readFile(fifo, "utf8")).toBe("unrelated user content");
        await rename(fifo, fifo + ".unrelated");
        await symlink(original, fifo);
        await assertPending();
        expect(await readlink(fifo)).toBe(original);
        await rm(fifo);
        execFileSync("mkfifo", ["-m", "600", fifo], { timeout: 5_000 });
        await assertPending();
        await rename(fifo, fifo + ".replacement");
        await rename(original, fifo);
        await expect(recovered.cleanupPending(plan)).resolves.toBe("released");
        await expect(recovered.inspectExact(plan)).resolves.toEqual({ status: "released" });
        await expect(lstat(fifo)).rejects.toMatchObject({ code: "ENOENT" });
        await expect(recovered.cleanupPending(plan)).resolves.toBe("released");
        expect(git(["rev-parse", "HEAD"]).trim()).toBe(plan.sourceCommit);
      } finally {
        for (const helper of helpers) if (helper.exitCode === null && helper.signalCode === null) helper.kill("SIGKILL");
        await rm(root, { recursive: true, force: true, maxRetries: 3 });
      }
    }
  );

  it.each(["preparing", "cleaning"] as const)(
    "settles a missing %s checkout only against the original repository and vacant Git registration",
    { timeout: 60_000 }, async phase => {
      const root = await realpath(await mkdtemp(join(tmpdir(), "joko-remote-pending-")));
      const repositoryRoot = join(root, "project");
      const storageRoot = join(root, "remote worktrees");
      const git = (args: readonly string[]) => execFileSync("git", args, {
        cwd: repositoryRoot, encoding: "utf8", windowsHide: true, timeout: 30_000
      });
      try {
        await mkdir(repositoryRoot);
        git(["init", "--initial-branch=main"]);
        git(["-c", "user.name=Joko Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-m", "initial"]);
        const hooks = join(root, "hooks");
        await mkdir(hooks);
        await writeFile(join(hooks, "post-checkout"), "#!/bin/sh\nprintf interrupted > late.txt\n", { mode: 0o755 });
        git(["config", "core.hooksPath", hooks]);
        const service = await localRemoteCheckoutService(storageRoot);
        const plan = await service.plan({
          sessionId: "child", sourceSessionId: "parent", workspaceId: "workspace-child", sourceCwd: repositoryRoot,
          authority: { ...authority, binding: { ...authority.binding, workspaceRoot: repositoryRoot } }
        });
        await expect(service.derive(plan)).rejects.toMatchObject({ code: "SOURCE_CHANGED", stateMayHaveChanged: true });
        git(["config", "--unset", "core.hooksPath"]);
        await rm(join(plan.path, "late.txt"));
        if (phase === "cleaning") {
          // Git refuses normal removal after cleanup durably records its intent.
          git(["worktree", "lock", plan.path]);
          await expect(service.cleanupPending(plan)).rejects.toMatchObject({ code: "REMOTE_FAILED", stateMayHaveChanged: true });
          git(["worktree", "unlock", plan.path]);
        }
        const recovered = await localRemoteCheckoutService(storageRoot);
        const manifestPath = join(storageRoot, "leases", plan.leaseId + ".json");
        const manifest = await readFile(manifestPath, "utf8");
        expect(JSON.parse(manifest)).toMatchObject({ phase, plan });
        const assertPending = async (code: string) => {
          await expect(recovered.cleanupPending(plan)).rejects.toMatchObject({ code });
          expect(await readFile(manifestPath, "utf8")).toBe(manifest);
          await expect(recovered.inspectExact(plan)).resolves.toEqual({ status: "pending" });
        };

        const moved = join(root, "moved");
        await rename(plan.path, moved);
        await assertPending("OUTCOME_UNKNOWN"); // Original path is still registered.
        await rename(moved, plan.path);
        git(["worktree", "move", plan.path, moved]);
        await assertPending("OUTCOME_UNKNOWN"); // Git now registers the same branch elsewhere.
        git(["worktree", "remove", moved]);

        const original = join(root, "original-project");
        await rename(repositoryRoot, original);
        execFileSync("git", ["clone", "--local", original, repositoryRoot], { windowsHide: true, timeout: 30_000 });
        expect(git(["rev-parse", "HEAD"]).trim()).toBe(plan.sourceCommit);
        await writeFile(join(repositoryRoot, "unrelated.txt"), "user content");
        await assertPending("LEASE_CONFLICT");
        expect(await readFile(join(repositoryRoot, "unrelated.txt"), "utf8")).toBe("user content");
        await rename(repositoryRoot, join(root, "replacement-project"));
        await rename(original, repositoryRoot);

        if (process.platform !== "win32") {
          await symlink(moved, plan.path);
          await assertPending("CHECKOUT_UNSAFE");
          expect(await readlink(plan.path)).toBe(moved);
          await rm(plan.path);
        }
        await expect(recovered.cleanupPending(plan)).resolves.toBe("released");
        await expect(recovered.inspectExact(plan)).resolves.toEqual({ status: "released" });
        await expect(recovered.cleanupPending(plan)).resolves.toBe("released");
        expect(git(["show-ref", "--verify", "--hash", "refs/heads/" + plan.branch]).trim()).toBe(plan.sourceCommit);
      } finally {
        await rm(root, { recursive: true, force: true, maxRetries: 3 });
      }
    }
  );

  const releaseTransports: ReadonlyArray<"ssh" | "device_peer"> =
    process.platform === "win32" ? ["device_peer"] : ["ssh", "device_peer"];
  it.each(releaseTransports)(
    "reconciles a releasing %s lease without reopening or repeating an uncertain removal",
    { timeout: 60_000 }, async transport => {
      const root = await realpath(await mkdtemp(join(tmpdir(), "joko-remote-release-recovery-")));
      const repositoryRoot = join(root, "project");
      const storageRoot = join(root, "worktrees");
      const git = (args: readonly string[]) => execFileSync("git", args, {
        cwd: repositoryRoot, encoding: "utf8", timeout: 30_000
      }).trim();
      try {
        await mkdir(repositoryRoot);
        git(["init", "--initial-branch=main"]);
        git(["-c", "user.name=Joko Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-m", "initial"]);
        const service = await localRemoteCheckoutService(storageRoot, transport);
        const plan = await service.plan({
          sessionId: "child", sourceSessionId: "parent", workspaceId: "workspace-child", sourceCwd: repositoryRoot,
          authority: transport === "device_peer" ? {
            ...authority, executionIdentity: "device-peer:desktop",
            binding: { kind: "device_peer", controllerDeviceId: "controller", targetDeviceId: "desktop", workspaceRoot: repositoryRoot }
          } : { ...authority, binding: { ...authority.binding, workspaceRoot: repositoryRoot } }
        });
        const lease = await service.derive(plan);
        expect(lease.remote.binding.kind).toBe(transport);
        git(["worktree", "lock", lease.path]);
        await expect(service.releaseExact(lease)).rejects.toMatchObject({ code: "REMOTE_FAILED", stateMayHaveChanged: true });
        git(["worktree", "unlock", lease.path]);
        const manifestPath = join(storageRoot, "leases", lease.id + ".json");
        const manifest = await readFile(manifestPath, "utf8");
        const record = JSON.parse(manifest) as {
          phase: string; pendingWriter?: { nonce: string }; repositoryCommon: string;
          checkoutGitDirectory: string; checkoutGitDevice: string; checkoutGitInode: string;
        };
        expect(record).toMatchObject({ phase: "releasing", plan, lease });
        const recovered = await localRemoteCheckoutService(storageRoot, transport);
        const assertPending = async () => {
          await expect(recovered.releaseExact(lease)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN", stateMayHaveChanged: true });
          expect(await readFile(manifestPath, "utf8")).toBe(manifest);
          await expect(recovered.inspectExact(plan)).resolves.toEqual({ status: "releasing", lease });
          await expect(recovered.assertExact(lease)).rejects.toMatchObject({ code: "LEASE_CONFLICT" });
          await expect(recovered.assertReleased(lease)).rejects.toMatchObject({ code: "LEASE_CONFLICT" });
        };
        await expect(recovered.releaseExact({ ...lease, acquiredAt: lease.acquiredAt + 1 })).rejects.toMatchObject({ code: "LEASE_CONFLICT" });
        await assertPending();
        const late = join(lease.path, "late.txt");
        await writeFile(late, "user bytes");
        await assertPending();
        expect(await readFile(late, "utf8")).toBe("user bytes");
        await rm(late);
        await assertPending(); // Cleaning the checkout cannot grant another remove.

        const moved = join(root, "moved");
        git(["worktree", "move", lease.path, moved]);
        expect(await realpath(git(["-C", moved, "rev-parse", "--path-format=absolute", "--git-common-dir"]))).toBe(await realpath(record.repositoryCommon));
        expect(await realpath(git(["-C", moved, "rev-parse", "--absolute-git-dir"]))).toBe(await realpath(record.checkoutGitDirectory));
        const identity = await lstat(record.checkoutGitDirectory, { bigint: true });
        expect([String(identity.dev), String(identity.ino)]).toEqual([record.checkoutGitDevice, record.checkoutGitInode]);
        await assertPending();
        git(["-C", moved, "switch", "--quiet", "--detach"]);
        await assertPending(); // Neither the old path nor its branch is registered, but the linked directory survives.

        const other = join(root, "other");
        git(["worktree", "add", "--quiet", other, lease.branch]);
        await writeFile(join(other, "unrelated.txt"), "keep me");
        git(["worktree", "remove", moved]);
        await expect(lstat(record.checkoutGitDirectory)).rejects.toMatchObject({ code: "ENOENT" });
        await assertPending();
        expect(git(["-C", other, "branch", "--show-current"])).toBe(lease.branch);
        git(["-C", other, "switch", "--quiet", "--detach"]);

        let fifo: string | undefined;
        if (transport === "ssh" && (process.platform === "linux" || process.platform === "darwin")) {
          expect(record.pendingWriter).toMatchObject({ nonce: expect.any(String) });
          fifo = join(storageRoot, "leases", lease.id + "." + plan.manifestId + "." + record.pendingWriter!.nonce + ".fifo");
          const reader = await open(fifo, fileConstants.O_RDONLY | fileConstants.O_NONBLOCK | fileConstants.O_NOFOLLOW);
          try { await assertPending(); }
          finally { await reader.close(); }
        } else {
          expect(record).not.toHaveProperty("pendingWriter");
        }
        await expect(recovered.releaseExact(lease)).resolves.toBe("released");
        await expect(recovered.assertReleased(lease)).resolves.toBeUndefined();
        await expect(recovered.releaseExact(lease)).resolves.toBe("released");
        if (fifo !== undefined) await expect(lstat(fifo)).rejects.toMatchObject({ code: "ENOENT" });
        expect(await readFile(join(other, "unrelated.txt"), "utf8")).toBe("keep me");
        expect(git(["show-ref", "--verify", "--hash", "refs/heads/" + lease.branch])).toBe(plan.sourceCommit);
      } finally {
        await rm(root, { recursive: true, force: true, maxRetries: 3 });
      }
    }
  );

  it.skipIf(process.platform === "win32")("derives and releases the exact POSIX sibling with a trailing space", { timeout: 60_000 }, async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "joko-ssh-sibling-")));
    const repositoryRoot = join(root, "project ");
    try {
      for (const name of ["project", "project "]) {
        const cwd = join(root, name);
        await mkdir(cwd);
        const git = (...args: string[]) => execFileSync("git", args, { cwd, timeout: 30_000 });
        git("init", "--initial-branch=main");
        await writeFile(join(cwd, "identity.txt"), name);
        git("add", "identity.txt");
        git("-c", "user.name=Joko Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", "identity");
      }
      const service = await localRemoteCheckoutService(join(root, "worktrees"));
      const plan = await service.plan({
        sessionId: "child", sourceSessionId: "parent", workspaceId: "workspace-child", sourceCwd: repositoryRoot,
        authority: { ...authority, binding: { ...authority.binding, workspaceRoot: repositoryRoot } }
      });
      expect(plan.repositoryRoot).toBe(repositoryRoot);
      const lease = await service.derive(plan);
      expect(await readFile(join(lease.path, "identity.txt"), "utf8")).toBe("project ");
      await service.assertExact(lease);
      await expect(service.releaseExact(lease)).resolves.toBe("released");
      expect(await readFile(join(root, "project", "identity.txt"), "utf8")).toBe("project");
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("resumes a released Git checkout from its exact releasing lease", { timeout: 60_000 }, async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "joko-remote-release-")));
    const repositoryRoot = join(root, "project");
    const storageRoot = join(root, "worktrees");
    const git = (args: readonly string[]) => execFileSync("git", args, {
      cwd: repositoryRoot, encoding: "utf8", windowsHide: true, timeout: 30_000
    });
    try {
      await mkdir(repositoryRoot);
      git(["init", "--initial-branch=main"]);
      git(["-c", "user.name=Joko Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-m", "initial"]);
      const service = await localRemoteCheckoutService(storageRoot);
      const plan = await service.plan({
        sessionId: "child", sourceSessionId: "parent", workspaceId: "workspace-child", sourceCwd: repositoryRoot,
        authority: { ...authority, binding: { ...authority.binding, workspaceRoot: repositoryRoot } }
      });
      const lease = await service.derive(plan);
      const manifestPath = join(storageRoot, "leases", `${lease.id}.json`);
      const active = JSON.parse(await readFile(manifestPath, "utf8")) as { phase: string };
      expect(active.phase).toBe("active");
      await expect(service.assertReleased(lease)).rejects.toMatchObject({ code: "LEASE_CONFLICT", stateMayHaveChanged: false });
      await expect(service.assertExact(lease)).resolves.toBeUndefined();
      await writeFile(manifestPath, JSON.stringify({ ...active, phase: "releasing" }));
      // A receipt without writer proof authorizes no retry while the checkout still exists.
      await expect(service.releaseExact(lease)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN", stateMayHaveChanged: true });
      await expect(service.inspectExact(plan)).resolves.toEqual({ status: "releasing", lease });
      git(["worktree", "remove", lease.path]);
      await expect(readFile(join(lease.path, ".git"))).rejects.toMatchObject({ code: "ENOENT" });
      expect(git(["worktree", "list", "--porcelain"]).split(/\r?\n/u)
        .filter((line) => line.startsWith("worktree "))).toHaveLength(1);

      await expect(service.inspectExact(plan)).resolves.toEqual({ status: "releasing", lease });
      await expect(service.assertExact(lease)).rejects.toMatchObject({ code: "LEASE_CONFLICT" });
      await expect(service.assertReleased(lease)).rejects.toMatchObject({ code: "LEASE_CONFLICT", stateMayHaveChanged: false });
      await expect(service.cleanupPending(plan)).rejects.toMatchObject({ code: "LEASE_CONFLICT" });
      const originalRepository = join(root, "original-project");
      await rename(repositoryRoot, originalRepository);
      execFileSync("git", ["clone", "--local", originalRepository, repositoryRoot], {
        windowsHide: true, timeout: 30_000
      });
      await expect(service.releaseExact(lease)).rejects.toMatchObject({ code: "LEASE_CONFLICT" });
      await expect(service.inspectExact(plan)).resolves.toEqual({ status: "releasing", lease });
      await rename(repositoryRoot, join(root, "replacement-project"));
      await rename(originalRepository, repositoryRoot);

      await expect(service.releaseExact(lease)).resolves.toBe("released");
      await expect(service.inspectExact(plan)).resolves.toEqual({ status: "released" });
      const released = await readFile(manifestPath);
      await expect(service.assertReleased(lease)).resolves.toBeUndefined();
      await expect(service.assertReleased({ ...lease, acquiredAt: lease.acquiredAt + 1 })).rejects.toMatchObject({ code: "LEASE_CONFLICT" });
      expect(await readFile(manifestPath)).toEqual(released);
      await expect(service.releaseExact(lease)).resolves.toBe("released");
      expect(git(["show-ref", "--verify", "--hash", `refs/heads/${lease.branch}`]).trim()).toBe(plan.sourceCommit);
    } finally {
      await rm(root, { recursive: true, force: true, maxRetries: 3 });
    }
  });
});

async function localRemoteCheckoutService(storageRoot: string, transport: "ssh" | "device_peer" = "ssh"): Promise<RemoteGitCheckoutService> {
  const node = await realpath(process.execPath);
  const nodeExecutable = transport === "device_peer" ? "joko-runtime:node" : node;
  return new RemoteGitCheckoutService({
    storageRoot, nodeExecutable,
    pathStyle: process.platform === "win32" ? "win32" : "posix",
    assertCurrent: () => undefined,
    execute: async request => {
      // Resolve the reserved Device runtime token at the transport boundary, not in the helper.
      expect(request.executable).toBe(nodeExecutable);
      return {
        stdout: execFileSync(node, request.args, {
          input: request.input, encoding: "utf8", windowsHide: true, timeout: request.timeoutMs
        }), stderr: "", exitCode: 0, outputCapped: false
      };
    }
  });
}

function extractRemoteHelper(request: RemoteGitCheckoutExecutionOptions): string {
  if (request.args.length !== 2 || request.args[0] !== "-e" || request.args[1] === undefined) {
    throw new Error("Remote Node command is malformed.");
  }
  return request.args[1];
}

function runRemoteHelper(
  request: RemoteGitCheckoutExecutionOptions,
  tracked: Buffer,
  gitCalls: string[][]
): RemoteSshExecutionResult {
  const file = "/srv/project/file.txt";
  const directory = {
    dev: 1, ino: 1, isDirectory: () => true, isFile: () => false, isSymbolicLink: () => false
  };
  const fileStat = () => ({
    dev: 1, ino: 2, size: tracked.length, mtimeMs: 1, mode: 0o100644,
    isDirectory: () => false, isFile: () => true, isSymbolicLink: () => false
  });
  const fakeFs = {
    constants: fileConstants,
    readFileSync: (target: string | number) => {
      if (target === 0) return request.input ?? "";
      if (target === 51) return tracked;
      throw new Error("Unexpected file read.");
    },
    lstatSync: (target: string) => {
      if (target === file) return fileStat();
      if (target === "/srv/project") return directory;
      throw new Error("Unexpected lstat.");
    },
    statSync: (target: string) => {
      if (target === "/srv/project/.git") return {
        dev: 1n, ino: 3n, isDirectory: () => true
      };
      throw new Error("Unexpected stat.");
    },
    realpathSync: (target: string) => target,
    existsSync: () => false,
    openSync: (target: string) => {
      if (target === file) return 51;
      throw new Error("Unexpected open.");
    },
    fstatSync: (fd: number) => {
      if (fd === 51) return fileStat();
      throw new Error("Unexpected fstat.");
    },
    closeSync: () => undefined
  };
  const fakeChildProcess = {
    spawnSync: (_executable: string, args: string[], options: { encoding?: string }) => {
      gitCalls.push(args);
      let output: string;
      let status = 0;
      const command = args.join(" ");
      if (command === "rev-parse --show-toplevel") output = "/srv/project\n";
      else if (command === "rev-parse --git-common-dir" || command === "rev-parse --git-dir") output = "/srv/project/.git\n";
      else if (command === "rev-parse --verify HEAD^{commit}") output = `${head}\n`;
      else if (command === "symbolic-ref --quiet --short HEAD") output = "main\n";
      else if (command === "ls-files --stage -z") output = `100644 ${"e".repeat(40)} 0\tfile.txt\0`;
      else if (command === "ls-files -v -z") output = "H file.txt\0";
      else if (command === "ls-files --cached -z") output = "file.txt\0";
      else if (command === "status --porcelain=v2 -z --untracked-files=all --ignored=matching"
        || command === "ls-files --others --exclude-standard -z") output = "";
      else if (command.startsWith("show-ref --verify --quiet")) { output = ""; status = 1; }
      else throw new Error(`Unexpected Git command: ${command}`);
      return { status, signal: null, stdout: options.encoding === "utf8" ? output : Buffer.from(output, "utf8") };
    }
  };
  let stdout = "";
  runInNewContext(extractRemoteHelper(request), {
    Buffer,
    TextDecoder,
    require: (name: string) => {
      if (name === "node:fs") return fakeFs;
      if (name === "node:path") return { posix };
      if (name === "node:crypto") return { createHash: createHashProxy };
      if (name === "node:child_process") return fakeChildProcess;
      throw new Error(`Unexpected module: ${name}`);
    },
    process: { env: { PATH: "/usr/bin:/bin", HOME: "/home/test" }, stdout: { write: (value: string) => { stdout += value; } } }
  });
  return { stdout, stderr: "", exitCode: 0, outputCapped: false };
}

function runWin32RemoteHelperProbe(request: RemoteGitCheckoutExecutionOptions): RemoteSshExecutionResult {
  const root = "C:\\work\\project";
  const gitDirectory = `${root}\\.git`;
  const directory = {
    dev: 1, ino: 1, isDirectory: () => true, isFile: () => false, isSymbolicLink: () => false
  };
  const fakeFs = {
    constants: fileConstants,
    readFileSync: (target: string | number) => {
      if (target === 0) return request.input ?? "";
      throw new Error(`Unexpected file read: ${String(target)}`);
    },
    lstatSync: (target: string) => {
      if (target === root) return directory;
      throw new Error(`Unexpected lstat: ${target}`);
    },
    statSync: (target: string) => {
      if (target === gitDirectory) return { dev: 1n, ino: 2n, isDirectory: () => true };
      throw new Error(`Unexpected stat: ${target}`);
    },
    realpathSync: (target: string) => win32.normalize(target),
    existsSync: () => false
  };
  const fakeChildProcess = {
    spawnSync: (_executable: string, args: string[], options: { encoding?: string }) => {
      const command = args.join(" ");
      let output = "";
      let status = 0;
      if (command === "rev-parse --show-toplevel") output = "C:/work/project\n";
      else if (command === "rev-parse --git-common-dir" || command === "rev-parse --git-dir") output = "C:/work/project/.git\n";
      else if (command === "rev-parse --verify HEAD^{commit}") output = `${head}\n`;
      else if (command === "symbolic-ref --quiet --short HEAD") output = "main\n";
      else if ([
        "ls-files --stage -z", "ls-files -v -z", "ls-files --cached -z",
        "status --porcelain=v2 -z --untracked-files=all --ignored=matching",
        "ls-files --others --exclude-standard -z"
      ].includes(command)) output = "";
      else { status = 1; }
      return { status, signal: null, stdout: options.encoding === "utf8" ? output : Buffer.from(output, "utf8") };
    }
  };
  let stdout = "";
  runInNewContext(extractRemoteHelper(request), {
    Buffer,
    TextDecoder,
    require: (name: string) => {
      if (name === "node:fs") return fakeFs;
      if (name === "node:path") return { posix, win32 };
      if (name === "node:crypto") return { createHash: createHashProxy };
      if (name === "node:child_process") return fakeChildProcess;
      throw new Error(`Unexpected module: ${name}`);
    },
    process: {
      platform: "win32",
      env: { PATH: "C:\\Windows\\System32", USERPROFILE: "C:\\Users\\test" },
      cwd: () => root,
      stdout: { write: (value: string) => { stdout += value; } }
    }
  });
  return { stdout, stderr: "", exitCode: 0, outputCapped: false };
}

function createHashProxy(algorithm: string) {
  return createHash(algorithm);
}
