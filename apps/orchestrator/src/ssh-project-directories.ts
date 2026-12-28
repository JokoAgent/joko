import { randomBytes } from "node:crypto";
import { posix } from "node:path";
import { capabilityNames, supportedExtraDirectoryAccessModes } from "@joko/contracts";
import { containsRecognizedCredential, type ApprovedDirectory, type RemoteWorkspaceBinding, type SshWorkspaceBinding,
  type TargetDescriptor } from "@joko/core";
import { isTargetDeleted, operationBodyHash, type OperationalStore, type RemoteHostRecord, type StoredTarget } from "@joko/store";

import type { ExtraDirectoryRecord, ProjectDirectoryInput } from "./extra-directory-manager.js";
import type { RemoteExecutionRouter } from "./remote-execution-router.js";
import type { RemoteHostRegistry } from "./remote-host-registry.js";
import { listRemoteHostDirectories } from "./remote-host-directory-browser.js";
import { visibleProject } from "./session-helper-projects.js";

export const sshDirectorySetting = "project.ssh_directories.v1";
const changed = () => new Error("Review the original SSH project and its directory grants again.");
const sameHost = (binding: RemoteWorkspaceBinding | undefined, expected: SshWorkspaceBinding) =>
  binding?.kind === "ssh" && binding.hostTargetId === expected.hostTargetId && binding.hostId === expected.hostId;

export const canonicalSshDirectory = (path: string, redact: (text: string) => string = text => text) =>
  path.length <= 4096 && path.trim() === path && !/[\p{C}\p{Zl}\p{Zp}\\]/u.test(path)
  && !containsRecognizedCredential(path) && redact(path) === path
  && posix.isAbsolute(path) && posix.resolve(path) === path && path !== "/";

const overlaps = (a: string, b: string) => a === b || a === "/" || b === "/" || a.startsWith(b + "/") || b.startsWith(a + "/");
export function sshDirectoriesOverlap(root: string, entries: readonly ProjectDirectoryInput[]) {
  const paths = [root, ...entries.map(row => row.path)];
  return paths.some((path, i) => paths.slice(0, i).some(other => overlaps(path, other)));
}

type Grant = Pick<ExtraDirectoryRecord, "id" | "path" | "access" | "approvedAt">;
function validGrant(value: unknown): value is Grant {
  if (!value || typeof value !== "object") return false;
  const row = value as Partial<Grant>;
  return typeof row.id === "string" && /^extra-[a-f0-9]{24}$/u.test(row.id) && typeof row.path === "string"
    && canonicalSshDirectory(row.path) && row.access === "read_write" && Number.isSafeInteger(row.approvedAt);
}

/** SSH approvals are never service-node filesystem roots. A lease is short
 * lived, but approval belongs to a specific account, pin and registered root.
 * Reconnecting to it requires a fresh file authority before each installation. */
export class SshProjectDirectories {
  constructor(private readonly store: OperationalStore, private readonly hosts: Pick<RemoteHostRegistry, "get">,
    private readonly execution: Pick<RemoteExecutionRouter, "files">) {}

  snapshot(target: StoredTarget, workspaceId: string) {
    const { remoteWorkspace: binding, id, backendId, trusted } = target.descriptor;
    if (binding?.kind !== "ssh") throw changed();
    const source = this.store.findTarget(binding.hostTargetId);
    let host: RemoteHostRecord | undefined;
    if (source && !isTargetDeleted(source) && visibleProject(target, true, true)) {
      try { host = this.hosts.get(binding.hostTargetId, binding.hostId); } catch { /* Removed or retired. */ }
    }
    const owner = host?.trust && host.targetId === binding.hostTargetId && host.id === binding.hostId
      ? operationBodyHash({ binding, id, workspaceId, owner: host.ownerId, hostname: host.hostname, port: host.port,
        user: host.user, createdAt: host.createdAt, trust: host.trust }) : undefined;
    const setting = this.store.findSetting("target", id, sshDirectorySetting);
    const value = setting?.value as { owner?: unknown; grants?: unknown } | undefined;
    const grants = value?.grants;
    const records: ExtraDirectoryRecord[] = [];
    if (owner && setting && value?.owner === owner && Array.isArray(grants) && grants.length <= 10
      && grants.every(validGrant) && new Set(grants.map(row => row.id)).size === grants.length
      && !sshDirectoriesOverlap(binding.workspaceRoot, grants)) {
      for (const { id: grantId, path, access, approvedAt } of grants) records.push({ id: grantId, path, access, approvedAt,
        workspaceId, targetId: id, approved: true, revision: setting.revision, updatedAt: setting.updatedAt });
    }
    const backend = this.store.getBackend(backendId).descriptor;
    const supported = backend.adapterKind === "pi" || backend.adapterKind === "claude-agent-sdk-stdio";
    const canAdd = !!owner && trusted && supported && host?.status.state === "ready"
      && supportedExtraDirectoryAccessModes(backend.capabilities.get(capabilityNames.workspaceExtraDirs)).includes("read_write");
    const stamp = JSON.stringify([target.revision.toString(), source?.revision.toString(), owner, host?.revision.toString(),
      setting?.revision.toString(), canAdd, records.map(row => row.id)]);
    return { stamp, records, owner, canAdd };
  }

  #protect(binding: SshWorkspaceBinding, entries: readonly ProjectDirectoryInput[]) {
    const reserved = [
      ...this.store.listTargets().flatMap(row => {
        const scope = row.descriptor.remoteWorkspace;
        return scope && sameHost(scope, binding) && !visibleProject(row, true, true) ? [scope.workspaceRoot] : [];
      }),
      ...this.store.listSessions({ includeArchived: true }).flatMap(({ descriptor: { worktree } }) =>
        worktree && sameHost(worktree.remote?.binding, binding) ? [worktree.path] : [])
    ];
    if (entries.some(row => reserved.some(path => overlaps(row.path, path)))) throw changed();
  }

  async #verify(binding: SshWorkspaceBinding, entries: readonly ProjectDirectoryInput[], check: () => void, signal: AbortSignal) {
    const current = () => { signal.throwIfAborted(); check(); };
    current();
    this.#protect(binding, entries);
    const authority = await this.execution.files(binding, signal);
    const assert = () => { current(); authority.assertCurrent(); };
    assert();
    for (const { path } of entries) {
      if (await authority.files.realpath(path, signal) !== path) throw changed();
      assert();
      if ((await authority.files.stat(path, signal)).kind !== "directory") throw changed();
      assert();
    }
    return () => { assert(); this.#protect(binding, entries); };
  }

  async prepare(target: StoredTarget, workspaceId: string, stamp: string, entries: readonly ProjectDirectoryInput[],
    check: () => void, signal: AbortSignal) {
    const { id, remoteWorkspace: binding } = target.descriptor;
    const snapshot = () => this.snapshot(this.store.getTarget(id), workspaceId);
    const { canAdd, records, owner } = snapshot();
    const current = () => { signal.throwIfAborted(); check(); if (snapshot().stamp !== stamp) throw changed(); };
    current();
    if (binding?.kind !== "ssh" || !owner || entries.length > 10 || sshDirectoriesOverlap(binding.workspaceRoot, entries)
      || entries.some(row => !canonicalSshDirectory(row.path) || row.access !== "read_write")) throw changed();
    const added = entries.filter(row => !records.some(item => item.path === row.path));
    if (added.length && !canAdd) throw changed();
    // Revocation and reordering must also work while the Host is offline.
    const recheck = added.length ? await this.#verify(binding, added, current, signal) : current;
    return () => {
      recheck();
      if (records.length === entries.length && records.every((row, i) => row.path === entries[i]?.path)) return false;
      const now = Date.now();
      const grants: Grant[] = entries.map(({ path, access }) => {
        const previous = records.find(item => item.path === path);
        return { id: previous?.id ?? "extra-" + randomBytes(12).toString("hex"), path, access, approvedAt: previous?.approvedAt ?? now };
      });
      this.store.setSetting("target", id, sshDirectorySetting, { owner, grants }, now);
      return true;
    };
  }

  async validate(target: TargetDescriptor, workspaceId: string, directories: readonly ApprovedDirectory[],
    signal: AbortSignal, check: () => void) {
    if (!directories.length) return;
    const current = () => {
      check();
      const stored = this.store.getTarget(target.id);
      const binding = stored.descriptor.remoteWorkspace;
      if (binding?.kind !== "ssh" || !sameHost(target.remoteWorkspace, binding) || stored.descriptor.backendId !== target.backendId
        || !this.snapshot(stored, workspaceId).canAdd || sshDirectoriesOverlap(target.remoteWorkspace!.workspaceRoot, directories)) throw changed();
      return binding;
    };
    const recheck = await this.#verify(current(), directories, current, signal);
    recheck();
  }

  async browse(binding: SshWorkspaceBinding, path: string, signal: AbortSignal, check: () => void) {
    check();
    const authority = await this.execution.files(binding, signal);
    return listRemoteHostDirectories(authority.files, path, signal, () => { check(); authority.assertCurrent(); });
  }
}
