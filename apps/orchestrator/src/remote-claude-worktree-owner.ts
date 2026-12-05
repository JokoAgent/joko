import { posix, win32 } from "node:path";

import type { SessionWorktreeBinding } from "@joko/core";
import { DEVICE_PEER_RUNTIME_EXECUTABLES } from "@joko/device-peer";
import {
  RemoteGitCheckoutDispatchDeniedError,
  RemoteGitCheckoutError,
  RemoteGitCheckoutService,
  type RemoteGitCheckoutAuthority,
  type RemoteGitCheckoutExecutionOptions,
  type RemoteGitCheckoutInspection,
  type RemoteGitCheckoutLease,
  type RemoteGitCheckoutPlan,
  type RemoteProcessTransportPort,
  type RemoteSshExecutionResult
} from "@joko/remote-ssh";
import type { OperationalStore, StoredTarget } from "@joko/store";

import { probeRemoteClaudeInstallation } from "./remote-claude-installation.js";
import type { RemoteExecutionRouter } from "./remote-execution-router.js";
import { matchesRemoteWorktreeTargetRevision } from "./ssh-worktree-rename-authority.js";

type WorktreeOwnerStore = Pick<OperationalStore, "getTarget" | "findSession" | "findSetting">;

interface OriginalCheckoutAuthority {
  readonly kind: "reclamation" | "display_rename";
  readonly authority: RemoteGitCheckoutAuthority;
  readonly assertCurrent: () => void;
}

/** A Session worktree owns its effective native directory under the original remote Target. */
export class RemoteClaudeWorktreeOwner {
  readonly #store: WorktreeOwnerStore;
  readonly #remoteExecution: Pick<RemoteExecutionRouter, "processes">;

  constructor(options: {
    readonly store: WorktreeOwnerStore;
    readonly remoteExecution: Pick<RemoteExecutionRouter, "processes">;
  }) {
    this.#store = options.store;
    this.#remoteExecution = options.remoteExecution;
  }

  async plan(input: {
    readonly target: StoredTarget;
    readonly sessionId: string;
    readonly sourceSessionId: string;
    readonly workspaceId: string;
    readonly sourceCwd: string;
    readonly sourceLease?: RemoteGitCheckoutLease;
    readonly signal?: AbortSignal;
  }): Promise<RemoteGitCheckoutPlan | undefined> {
    const current = this.#store.getTarget(input.target.descriptor.id);
    if (current.revision !== input.target.revision) throw new RemoteGitCheckoutError("AUTHORITY_CHANGED");
    const captured = await this.#capture(current, input.signal);
    try {
      return await captured.service.plan({
        sessionId: input.sessionId,
        sourceSessionId: input.sourceSessionId,
        workspaceId: input.workspaceId,
        sourceCwd: input.sourceCwd,
        ...(input.sourceLease === undefined ? {} : { sourceLease: input.sourceLease }),
        authority: captured.authority
      }, input.signal);
    } catch (error) {
      if (error instanceof RemoteGitCheckoutError && error.code === "NOT_GIT_REPOSITORY") return undefined;
      throw error;
    }
  }

  async derive(plan: RemoteGitCheckoutPlan, signal?: AbortSignal, assertEffectCurrent?: () => void): Promise<RemoteGitCheckoutLease> {
    const captured = await this.#captureFor(plan.remote, { signal, assertEffectCurrent });
    return captured.service.derive(plan, signal);
  }

  async inspectExact(plan: RemoteGitCheckoutPlan, signal?: AbortSignal, assertReclamationCurrent?: () => void): Promise<RemoteGitCheckoutInspection> {
    return (await this.#captureFor(plan.remote, { signal, assertReclamationCurrent })).service.inspectExact(plan, signal);
  }

  async cleanupPending(plan: RemoteGitCheckoutPlan, signal?: AbortSignal, assertReclamationCurrent?: () => void): Promise<"absent" | "released" | "preserved"> {
    return (await this.#captureFor(plan.remote, { signal, assertReclamationCurrent })).service.cleanupPending(plan, signal);
  }

  async assertExact(sessionId: string, binding: SessionWorktreeBinding, signal?: AbortSignal): Promise<void> {
    const lease = remoteLeaseFromBinding(sessionId, binding);
    await (await this.#captureFor(lease.remote, { signal, adopted: { sessionId, binding } })).service.assertExact(lease, signal);
  }

  async assertReleased(sessionId: string, binding: SessionWorktreeBinding): Promise<void> {
    const lease = remoteLeaseFromBinding(sessionId, binding);
    await (await this.#captureFor(lease.remote, { adopted: { sessionId, binding } })).service.assertReleased(lease);
  }

  async releaseExact(sessionId: string, binding: SessionWorktreeBinding, signal?: AbortSignal, assertReclamationCurrent?: () => void): Promise<"released" | "preserved"> {
    const lease = remoteLeaseFromBinding(sessionId, binding);
    return (await this.#captureFor(lease.remote, { signal, assertReclamationCurrent, adopted: { sessionId, binding } })).service.releaseExact(lease, signal);
  }

  async #captureFor(
    expected: RemoteGitCheckoutAuthority & { readonly manifestId: string },
    { signal, assertEffectCurrent, assertReclamationCurrent, adopted }: {
      readonly signal?: AbortSignal | undefined;
      readonly assertEffectCurrent?: (() => void) | undefined;
      readonly assertReclamationCurrent?: (() => void) | undefined;
      readonly adopted?: { readonly sessionId: string; readonly binding: SessionWorktreeBinding };
    }
  ): Promise<{ readonly authority: RemoteGitCheckoutAuthority; readonly service: RemoteGitCheckoutService }> {
    const target = this.#store.getTarget(expected.targetId);
    let original: OriginalCheckoutAuthority | undefined;
    if (expected.binding.kind === "ssh" && assertReclamationCurrent !== undefined) {
      original = { kind: "reclamation", authority: expected, assertCurrent: assertReclamationCurrent };
    } else if (expected.binding.kind === "ssh" && adopted !== undefined && target.revision.toString() !== expected.targetRevision) {
      original = { kind: "display_rename", authority: expected, assertCurrent: () => {
        if (!matchesRemoteWorktreeTargetRevision(this.#store, target, adopted.sessionId, adopted.binding)) {
          throw new RemoteGitCheckoutError("AUTHORITY_CHANGED");
        }
      } };
    }
    if (original !== undefined && (target.descriptor.remoteWorkspace === undefined
      || !sameBinding(target.descriptor.remoteWorkspace, expected.binding))) throw new RemoteGitCheckoutError("AUTHORITY_CHANGED");
    const captured = await this.#capture(target, signal, assertEffectCurrent, original);
    if (!sameStableAuthority(captured.authority, expected)
      || (original === undefined && captured.authority.targetRevision !== expected.targetRevision)) {
      throw new RemoteGitCheckoutError("AUTHORITY_CHANGED");
    }
    return captured;
  }

  async #capture(
    target: StoredTarget,
    signal?: AbortSignal,
    assertEffectCurrent?: () => void,
    original?: OriginalCheckoutAuthority
  ): Promise<{ readonly authority: RemoteGitCheckoutAuthority; readonly service: RemoteGitCheckoutService }> {
    const remote = target.descriptor.remoteWorkspace;
    if (remote === undefined || !target.descriptor.trusted || !target.descriptor.managed) {
      throw new RemoteGitCheckoutError("AUTHORITY_CHANGED");
    }
    original?.assertCurrent();
    const captured = await this.#remoteExecution.processes(remote, signal);
    captured.assertCurrent();
    const remotePath = captured.pathStyle === "win32" ? win32 : posix;
    const processes = captured.processes;
    const authority: RemoteGitCheckoutAuthority = Object.freeze({
      targetId: target.descriptor.id,
      binding: remote,
      executionIdentity: captured.executionIdentity,
      targetRevision: target.revision.toString()
    });
    const assertCurrent = (): void => {
      captured.assertCurrent();
      original?.assertCurrent();
      const current = this.#store.getTarget(target.descriptor.id);
      const currentRemote = current.descriptor.remoteWorkspace;
      if (current.revision !== target.revision
        || current.descriptor.backendId !== target.descriptor.backendId
        || currentRemote === undefined || !sameBinding(currentRemote, remote)) {
        throw new RemoteGitCheckoutError("AUTHORITY_CHANGED");
      }
    };
    assertCurrent();
    if (original !== undefined && !sameStableAuthority(authority, original.authority)) {
      throw new RemoteGitCheckoutError("AUTHORITY_CHANGED");
    }
    let nodeExecutable: string, storageRoot: string;
    if (captured.kind === "device_peer") {
      nodeExecutable = DEVICE_PEER_RUNTIME_EXECUTABLES.node;
      const location = await executeRemoteProcess(processes, remote.workspaceRoot, {
        executable: nodeExecutable, args: ["-e", "process.stdout.write(require('node:fs').realpathSync.native(require('node:os').homedir()))"],
        timeoutMs: 5_000, ...(signal === undefined ? {} : { signal })
      }, assertCurrent);
      const home = location.stdout;
      if (location.exitCode !== 0 || !remotePath.isAbsolute(home) || remotePath.normalize(home) !== home || home.length > 32_768 || /[\0\r\n]/u.test(home)) {
        throw new RemoteGitCheckoutError("UNAVAILABLE");
      }
      storageRoot = remotePath.join(home, ".joko", "runtime", "v1", "claude-code", "worktrees");
    } else {
      const installation = await probeRemoteClaudeInstallation(processes, remote.workspaceRoot, original === undefined ? captured.assertCurrent : assertCurrent, signal);
      if (installation.state !== "ready" || installation.workspaceRoot !== remote.workspaceRoot) throw new RemoteGitCheckoutError("UNAVAILABLE");
      nodeExecutable = installation.nodeExecutable;
      storageRoot = remotePath.join(installation.runtimeRoot, "worktrees");
    }
    assertCurrent();
    const service = new RemoteGitCheckoutService({
      storageRoot,
      nodeExecutable,
      pathStyle: captured.pathStyle,
      assertCurrent: (expected, operation) => {
        assertCurrent();
        const matchesOriginal = original !== undefined
          && sameStableAuthority(original.authority, expected) && original.authority.targetRevision === expected.targetRevision
          && (original.kind === "reclamation"
            ? operation === "inspect" || operation === "cleanup" || operation === "release"
            : operation === "assert" || operation === "assertReleased" || operation === "release");
        if (!sameStableAuthority(authority, expected)
          || (!matchesOriginal && authority.targetRevision !== expected.targetRevision)) {
          throw new RemoteGitCheckoutError("AUTHORITY_CHANGED");
        }
      },
      execute: async (options) => {
        assertCurrent();
        const assertDispatch = assertEffectCurrent === undefined && original === undefined ? undefined : () => {
          try { assertCurrent(); assertEffectCurrent?.(); }
          catch { throw new RemoteGitCheckoutDispatchDeniedError(); }
        };
        assertDispatch?.();
        const outcome = await executeRemoteProcess(processes, remote.workspaceRoot, options, assertDispatch);
        assertCurrent();
        return outcome;
      }
    });
    return { authority, service };
  }
}

export function remoteLeaseFromBinding(sessionId: string, binding: SessionWorktreeBinding): RemoteGitCheckoutLease {
  if (binding.remote === undefined || binding.state !== "active"
    || binding.workspaceId !== `worktree-${sessionId}`
    || binding.sourceStrategy !== "explicit" || binding.sourceRefreshed !== false) {
    throw new RemoteGitCheckoutError("INVALID_ARGUMENT");
  }
  return {
    id: binding.leaseId,
    sessionId,
    path: binding.path,
    repositoryRoot: binding.repositoryRoot,
    branch: binding.branch,
    source: {
      ref: binding.sourceRef,
      commit: binding.sourceCommit,
      strategy: "explicit",
      refreshed: false
    },
    acquiredAt: binding.acquiredAt,
    remote: binding.remote
  };
}

export function remoteBindingFromLease(workspaceId: string, lease: RemoteGitCheckoutLease): SessionWorktreeBinding {
  return {
    leaseId: lease.id,
    workspaceId,
    path: lease.path,
    repositoryRoot: lease.repositoryRoot,
    branch: lease.branch,
    sourceRef: lease.source.ref,
    sourceCommit: lease.source.commit,
    sourceStrategy: lease.source.strategy,
    sourceRefreshed: lease.source.refreshed,
    remote: lease.remote,
    state: "active",
    acquiredAt: lease.acquiredAt,
    updatedAt: Date.now()
  };
}

function sameStableAuthority(left: RemoteGitCheckoutAuthority, right: RemoteGitCheckoutAuthority): boolean {
  return left.targetId === right.targetId
    && left.executionIdentity === right.executionIdentity
    && sameBinding(left.binding, right.binding);
}

function sameBinding(
  left: RemoteGitCheckoutAuthority["binding"],
  right: RemoteGitCheckoutAuthority["binding"]
): boolean {
  return left.kind === right.kind && JSON.stringify(left) === JSON.stringify(right);
}

async function executeRemoteProcess(
  processes: RemoteProcessTransportPort,
  workspaceRoot: string,
  options: RemoteGitCheckoutExecutionOptions,
  assertDispatch?: () => void
): Promise<RemoteSshExecutionResult> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(new Error("The remote checkout request timed out.")), options.timeoutMs ?? 120_000);
  timeout.unref?.();
  const abort = (): void => controller.abort(options.signal?.reason);
  options.signal?.addEventListener("abort", abort, { once: true });
  try {
    if (options.signal?.aborted) abort();
    controller.signal.throwIfAborted();
    const handle = await processes.open({
      executable: options.executable,
      args: [...options.args],
      cwd: options.cwd ?? workspaceRoot,
      signal: controller.signal
    });
    const ignoreLateError = () => undefined;
    handle.on("error", ignoreLateError);
    for (const stream of [handle.stdin, handle.stdout, handle.stderr]) stream.on("error", ignoreLateError);
    try { controller.signal.throwIfAborted(); assertDispatch?.(); }
    catch (error) {
      // The fixed helper waits for stdin before touching the checkout.
      const terminate = controller.signal.aborted ? "SIGKILL" : "SIGTERM";
      controller.abort();
      try { handle.kill(terminate); } catch { /* The process may already be closed. */ }
      throw error;
    }
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    const maximumBytes = 1024 * 1024;
    const collect = (target: Buffer[], stream: "stdout" | "stderr") => (chunk: Buffer | string): void => {
      const value = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
      const current = stream === "stdout" ? stdoutBytes : stderrBytes;
      const accepted = Math.max(0, Math.min(value.byteLength, maximumBytes - current));
      if (accepted > 0) target.push(value.subarray(0, accepted));
      if (stream === "stdout") stdoutBytes += accepted;
      else stderrBytes += accepted;
      if (accepted < value.byteLength) {
        controller.abort(new Error("The remote checkout response exceeded its byte limit."));
      }
    };
    const onStdout = collect(stdout, "stdout"), onStderr = collect(stderr, "stderr");
    handle.stdout.on("data", onStdout);
    handle.stderr.on("data", onStderr);
    return await new Promise<RemoteSshExecutionResult>((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        controller.signal.removeEventListener("abort", cancel);
        for (const stream of [handle.stdin, handle.stdout, handle.stderr]) stream.off("error", fail);
        handle.stdout.off("data", onStdout);
        handle.stderr.off("data", onStderr);
      };
      const fail = (error: Error): void => {
        if (settled) return;
        settled = true;
        cleanup();
        try { handle.kill("SIGKILL"); } catch { /* The original process may already be gone. */ }
        reject(error);
      };
      const cancel = () => fail(controller.signal.reason);
      controller.signal.addEventListener("abort", cancel, { once: true });
      handle.once("error", fail);
      for (const stream of [handle.stdin, handle.stdout, handle.stderr]) stream.once("error", fail);
      handle.once("exit", (code, signalCode) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (controller.signal.aborted) { reject(controller.signal.reason); return; }
        resolve({ stdout: Buffer.concat(stdout).toString("utf8"), stderr: Buffer.concat(stderr).toString("utf8"), exitCode: code,
          ...(signalCode === null ? {} : { signal: signalCode }), outputCapped: false });
      });
      if (controller.signal.aborted) { cancel(); return; }
      if (options.input === undefined) handle.stdin.end();
      else handle.stdin.end(options.input, "utf8");
    });
  } finally {
    clearTimeout(timeout);
    options.signal?.removeEventListener("abort", abort);
  }
}
