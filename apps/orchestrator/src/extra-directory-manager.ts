import { createHash } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import { isAbsolute, resolve, posix, win32 } from "node:path";

import { JokoError, type ApprovedDirectory, type TargetDescriptor } from "@joko/core";
import type { OperationalStore, SettingRecord, StoredTarget } from "@joko/store";
import { sshDirectorySetting, type SshProjectDirectories } from "./ssh-project-directories.js";

const SETTING_PREFIX = "extra_directory.";
const PROJECT_ORDER = "project.directory_order";
const MAX_EXTRA_DIRECTORIES = 32;

export type ExtraDirectoryAccess = ApprovedDirectory["access"];

export interface ProjectDirectoryInput {
  readonly path: string;
  readonly access: ExtraDirectoryAccess;
}

export interface ExtraDirectoryRecord extends ApprovedDirectory {
  readonly workspaceId: string;
  readonly targetId: string;
  readonly approved: true;
  readonly approvedAt: number;
  readonly updatedAt: number;
  readonly revision: bigint;
}

interface PersistedExtraDirectory {
  readonly id: string;
  readonly workspaceId: string;
  readonly targetId: string;
  readonly path: string;
  readonly access: ExtraDirectoryAccess;
  readonly approved: true;
  readonly approvedAt: number;
}

/**
 * Authoritative service-node registry for paths explicitly approved by an
 * owner. Only canonical regular directories written by this manager are ever
 * projected or passed to an adapter.
 */
export class ExtraDirectoryManager {
  readonly #workbenchGrants = new Map<string, {
    readonly revision: bigint;
    readonly records: readonly { readonly record: ExtraDirectoryRecord; readonly current: (() => boolean) | undefined }[];
    readonly current: () => boolean;
  }>();
  constructor(private readonly store: OperationalStore, readonly ssh?: SshProjectDirectories) {}

  /** Derived runtime projection of the Partner workbench's single durable
   * grant. It never creates a second approval record or consumes the ordinary
   * 32-directory allowance. Only its owning manager can refresh this scope. */
  replaceWorkbenchGrant(input: {
    readonly targetId: string;
    readonly revision: bigint;
    readonly directories: readonly { readonly path: string; readonly addedAt: number; readonly current?: () => boolean }[];
    readonly current: () => boolean;
  }): void {
    if (input.directories.length > 50) throw directoryError("WORKBENCH_DIRECTORY_LIMIT", "The workbench project limit was exceeded.", "Refresh its durable state.");
    const previous = this.#workbenchGrants.get(input.targetId);
    if (previous !== undefined && previous.revision > input.revision) return;
    const target = this.store.getTarget(input.targetId);
    const records = input.directories.map((directory) => {
      const binding = target.descriptor.remoteWorkspace;
      const paths = binding?.kind === "device_peer" ? binding.workspaceRoot.startsWith("/") ? posix : win32 : undefined;
      if (paths ? !paths.isAbsolute(directory.path) || paths.normalize(directory.path) !== directory.path : !isAbsolute(directory.path) || resolve(directory.path) !== directory.path) throw directoryError("WORKBENCH_DIRECTORY_INVALID", "The workbench project path is invalid.", "Choose a canonical project directory.");
      const record: ExtraDirectoryRecord = { id: stableDirectoryId(input.targetId, directory.path), workspaceId: workspaceIdForTarget(target), targetId: input.targetId,
        path: directory.path, access: "read_write", approved: true, approvedAt: directory.addedAt, updatedAt: directory.addedAt, revision: input.revision };
      return { record, current: directory.current };
    });
    this.#workbenchGrants.set(input.targetId, { revision: input.revision, records, current: input.current });
  }

  async add(input: {
    readonly workspaceId: string;
    readonly serverPath: string;
    readonly access: ExtraDirectoryAccess;
  }, assertCurrent?: () => void): Promise<ExtraDirectoryRecord> {
    const target = this.requireWorkspace(input.workspaceId);
    if (target.descriptor.remoteWorkspace) throw directoryError("EXTRA_DIRECTORY_REMOTE_REVIEW_REQUIRED",
      "A remote project cannot add a service-node path.", "Review the directories on the project computer.");
    const canonicalPath = await canonicalDirectory(input.serverPath);
    assertCurrent?.();
    if (this.requireWorkspace(input.workspaceId).revision !== target.revision) throw directoryError("PROJECT_DIRECTORY_CHANGED",
      "The workspace changed.", "Review the workspace before adding a directory.");
    const existing = this.#ordinary().filter((entry) => entry.targetId === target.descriptor.id);
    const duplicate = existing.find((entry) => samePath(entry.path, canonicalPath));
    if (duplicate !== undefined) {
      if (duplicate.access === input.access) return duplicate;
      throw directoryError(
        "EXTRA_DIRECTORY_ALREADY_APPROVED",
        "The directory is already approved with a different access level.",
        "Remove the existing approval before adding it with another access level."
      );
    }
    if (existing.length >= MAX_EXTRA_DIRECTORIES) {
      throw directoryError(
        "EXTRA_DIRECTORY_LIMIT_REACHED",
        `A workspace can approve at most ${MAX_EXTRA_DIRECTORIES} extra directories.`,
        "Remove an unused directory approval and retry."
      );
    }
    const workspaceId = workspaceIdForTarget(target);
    const now = Date.now();
    const id = stableDirectoryId(target.descriptor.id, canonicalPath);
    const value: PersistedExtraDirectory = {
      id,
      workspaceId,
      targetId: target.descriptor.id,
      path: canonicalPath,
      access: input.access,
      approved: true,
      approvedAt: now
    };
    const setting = this.store.setSetting("target", target.descriptor.id, `${SETTING_PREFIX}${id}`, value, now);
    return fromSetting(setting, value);
  }

  remove(id: string): ExtraDirectoryRecord {
    const normalizedId = requiredId(id);
    for (const setting of this.store.listSettings("target")) {
      if (setting.key !== `${SETTING_PREFIX}${normalizedId}`) continue;
      const parsed = parseSetting(setting);
      if (parsed === undefined) continue;
      this.store.deleteSetting(setting.scopeType, setting.scopeId, setting.key);
      return parsed;
    }
    throw directoryError(
      "EXTRA_DIRECTORY_NOT_FOUND",
      "The approved extra directory does not exist.",
      "Refresh the workspace snapshot and select an existing directory approval."
    );
  }

  get(id: string): ExtraDirectoryRecord {
    const normalizedId = requiredId(id);
    const value = this.list().find((entry) => entry.id === normalizedId);
    if (value === undefined) {
      throw directoryError(
        "EXTRA_DIRECTORY_NOT_FOUND",
        "The approved extra directory does not exist.",
        "Refresh the workspace snapshot and select an existing directory approval."
      );
    }
    return value;
  }

  list(): readonly ExtraDirectoryRecord[] {
    const byId = new Map(this.#ordinary().map((entry) => [entry.id, entry]));
    if (this.ssh) for (const setting of this.store.listSettings("target")) {
      if (setting.key !== sshDirectorySetting) continue;
      const target = this.store.findTarget(setting.scopeId);
      if (target?.descriptor.remoteWorkspace?.kind !== "ssh") continue;
      for (const entry of this.ssh.snapshot(target, workspaceIdForTarget(target)).records) byId.set(entry.id, entry);
    }
    for (const grant of this.#workbenchGrants.values()) {
      if (!grant.current()) continue;
      for (const { record, current } of grant.records) if (!current || current()) byId.set(record.id, record);
    }
    return [...byId.values()].sort((left, right) => left.workspaceId.localeCompare(right.workspaceId));
  }

  #ordinary(targetId?: string): readonly ExtraDirectoryRecord[] {
    const settings = this.store.listSettings("target", targetId);
    const ranks = new Map<string, number>();
    for (const setting of settings) {
      if (setting.key !== PROJECT_ORDER || !Array.isArray(setting.value)) continue;
      setting.value.forEach((id, rank) => { if (typeof id === "string") ranks.set(setting.scopeId + ":" + id, rank); });
    }
    const rank = (row: ExtraDirectoryRecord) => ranks.get(row.targetId + ":" + row.id) ?? MAX_EXTRA_DIRECTORIES;
    return settings
      .filter((setting) => setting.key.startsWith(SETTING_PREFIX) && !this.store.findTarget(setting.scopeId)?.descriptor.remoteWorkspace)
      .map(parseSetting)
      .filter((value): value is ExtraDirectoryRecord => value !== undefined)
      .sort((left, right) => left.workspaceId.localeCompare(right.workspaceId) || rank(left) - rank(right) || left.path.localeCompare(right.path));
  }

  // Only ordinary approvals are editable here. Keep task selections and the
  // workbench projection out of the list and the compare-and-swap stamp.
  projectSnapshot(targetId: string) {
    const target = this.store.getTarget(targetId);
    if (target.descriptor.remoteWorkspace?.kind === "ssh" && this.ssh) return this.ssh.snapshot(target, workspaceIdForTarget(target));
    const records = this.#ordinary(targetId);
    const order = this.store.findSetting("target", targetId, PROJECT_ORDER);
    const stamp = JSON.stringify([target.revision.toString(), order?.revision.toString(),
      ...records.map(entry => [entry.id, entry.revision.toString()])]);
    return { records, stamp, canAdd: !target.descriptor.remoteWorkspace };
  }

  retireProjectDirectories(targetId: string) {
    for (const setting of this.store.listSettings("target", targetId)) {
      if (setting.key === sshDirectorySetting || setting.key === PROJECT_ORDER || setting.key.startsWith(SETTING_PREFIX)) {
        this.store.deleteSetting("target", targetId, setting.key);
      }
    }
  }

  /** Initial approvals are separate from trust in the new project. Capture
   * the selected folders before the owner decides, then check their identities
   * again in the very transaction inserting the untrusted target. */
  async prepareInitialProjectDirectories(root: string, directories: readonly ProjectDirectoryInput[], check: () => void) {
    const invalid = () => directoryError("PROJECT_DIRECTORY_CHANGED", "The selected project directories changed.",
      "Review the additional directories again.");
    if (directories.length > 10) throw invalid();
    const selected: (ProjectDirectoryInput & { dev: bigint; ino: bigint; birthtimeNs: bigint })[] = [];
    for (const { path, access } of directories) {
      check();
      if (access !== "read_only" && access !== "read_write" || samePath(path, root)
        || selected.some(entry => samePath(entry.path, path)) || await canonicalDirectory(path) !== path) throw invalid();
      const { dev, ino, birthtimeNs } = await lstat(path, { bigint: true });
      if (!ino) throw invalid();
      selected.push({ path, access, dev, ino, birthtimeNs });
    }
    check();
    const verify = () => {
      for (const entry of selected) {
        const info = lstatSync(entry.path, { bigint: true });
        if (!info.isDirectory() || info.isSymbolicLink() || info.dev !== entry.dev || info.ino !== entry.ino
          || info.birthtimeNs !== entry.birthtimeNs || realpathSync.native(entry.path) !== entry.path) throw invalid();
      }
    };
    const stamp = selected.map(item => [item.path, item.access, String(item.dev), String(item.ino), String(item.birthtimeNs)]);
    return { stamp, verify, commit: (targetId: string, workspaceId: string) => {
      const target = this.store.getTarget(targetId);
      if (target.descriptor.trusted || target.descriptor.managed || target.descriptor.remoteWorkspace
        || target.descriptor.workspaceRoot !== root || workspaceIdForTarget(target) !== workspaceId
        || this.#ordinary(targetId).length) throw invalid();
      verify();
      const now = Date.now();
      const order = selected.map(({ path, access }) => {
        const id = stableDirectoryId(targetId, path);
        const value: PersistedExtraDirectory = { id, targetId, workspaceId, path, access, approved: true, approvedAt: now };
        this.store.setSetting("target", targetId, SETTING_PREFIX + id, value, now);
        return id;
      });
      if (order.length) this.store.setSetting("target", targetId, PROJECT_ORDER, order, now);
    } };
  }

  /** Resolve paths after explicit approval. Invoke the returned closure inside
   * the same store transaction as the target and operation receipt. */
  async prepareProjectReplacement(targetId: string, expectedStamp: string, directories: readonly ProjectDirectoryInput[],
    assertCurrent: () => void, signal = new AbortController().signal): Promise<() => boolean> {
    const invalid = () => directoryError("PROJECT_DIRECTORY_CHANGED", "The reviewed project directories changed.",
      "Review the current project and use only canonical additional directories.");
    assertCurrent();
    const target = this.store.getTarget(targetId);
    if (target.descriptor.remoteWorkspace?.kind === "ssh" && this.ssh) {
      return this.ssh.prepare(target, workspaceIdForTarget(target), expectedStamp, directories, assertCurrent, signal);
    }
    const current = this.projectSnapshot(targetId);
    if (target.descriptor.remoteWorkspace || target.descriptor.managed || expectedStamp !== current.stamp || directories.length > 10) throw invalid();
    const idFor = (path: string) => stableDirectoryId(targetId, path);
    const desired = new Map<string, { path: string; access: ExtraDirectoryAccess; dev?: bigint; ino?: bigint }>();
    for (const directory of directories) {
      const { path, access } = directory;
      if (!isAbsolute(path) || path !== resolve(path) || path !== path.trim() || samePath(path, target.descriptor.workspaceRoot)
        || (access !== "read_only" && access !== "read_write")) throw invalid();
      const id = idFor(path);
      if (desired.has(id)) throw invalid();
      const existing = current.records.find(row => row.id === id);
      if (existing) {
        if (existing.access !== access || existing.path !== path) throw invalid();
        desired.set(id, { path, access });
        continue;
      }
      if (access !== "read_write" || !target.descriptor.trusted || await canonicalDirectory(path) !== path) throw invalid();
      assertCurrent();
      const info = await lstat(path, { bigint: true });
      assertCurrent();
      if (!info.isDirectory() || info.isSymbolicLink()) throw invalid();
      desired.set(id, { path, access, dev: info.dev, ino: info.ino });
    }
    return () => {
      assertCurrent();
      if (this.projectSnapshot(targetId).stamp !== expectedStamp) throw invalid();
      const order = [...desired.keys()];
      if (order.length === current.records.length && current.records.every((row, i) => row.id === order[i])) return false;
      const now = Date.now();
      for (const [id, entry] of desired) {
        if (entry.dev === undefined) continue;
        const info = lstatSync(entry.path, { bigint: true });
        if (!info.isDirectory() || info.isSymbolicLink() || info.dev !== entry.dev || info.ino !== entry.ino
          || realpathSync.native(entry.path) !== entry.path) throw invalid();
        const value: PersistedExtraDirectory = { id, targetId, workspaceId: workspaceIdForTarget(target),
          access: entry.access, path: entry.path, approved: true, approvedAt: now };
        this.store.setSetting("target", targetId, SETTING_PREFIX + id, value, now);
      }
      for (const row of current.records) if (!desired.has(row.id)) this.store.deleteSetting("target", targetId, SETTING_PREFIX + row.id);
      if (order.length) this.store.setSetting("target", targetId, PROJECT_ORDER, order, now);
      else this.store.deleteSetting("target", targetId, PROJECT_ORDER);
      return true;
    };
  }

  listForTarget(targetId: string): readonly ExtraDirectoryRecord[] {
    const ordinary = this.#ordinary(targetId);
    const grant = this.#workbenchGrants.get(targetId);
    if (!grant?.current()) return ordinary;
    const byId = new Map(ordinary.map((entry) => [entry.id, entry]));
    for (const { record, current } of grant.records) if (!current || current()) byId.set(record.id, record);
    return [...byId.values()];
  }

  #native(targetId: string) {
    if (this.store.findTarget(targetId)?.descriptor.remoteWorkspace?.kind !== "ssh") return this.listForTarget(targetId);
    const snapshot = this.projectSnapshot(targetId);
    return snapshot.canAdd ? snapshot.records : [];
  }

  async validateSsh(target: TargetDescriptor, directories: readonly ApprovedDirectory[], signal: AbortSignal) {
    if (!this.ssh || target.remoteWorkspace?.kind !== "ssh") throw new Error("Missing SSH directory authority.");
    await this.ssh.validate(target, workspaceIdForTarget(this.store.getTarget(target.id)), directories, signal,
      () => this.assertCurrent(target.id, directories));
  }

  assertCurrent(targetId: string, directories: readonly ApprovedDirectory[]): void {
    if (directories.length === 0) return;
    const ssh = this.store.findTarget(targetId)?.descriptor.remoteWorkspace?.kind === "ssh";
    const current = new Map(this.#native(targetId).map((entry) => [entry.id, entry]));
    const workbench = this.#workbenchGrants.get(targetId)?.records;
    for (const directory of directories) {
      const entry = current.get(directory.id);
      if (entry && (ssh ? entry.path === directory.path : samePath(entry.path, directory.path)) && entry.access === directory.access) {
        // SSH uses a fresh random approval ID on every regrant. Reordering
        // the other entries never changes this grant's identity.
        if (ssh) continue;
        // A Workbench revision covers the whole project list. Its per-project
        // approval time remains stable when a different project changes.
        const sameApproval = workbench?.some(({ record }) => record === entry)
          ? "approvedAt" in directory && entry.approvedAt === directory.approvedAt
          : "revision" in directory && entry.revision === directory.revision;
        if (sameApproval) continue;
      }
      throw directoryError("EXTRA_DIRECTORY_APPROVAL_CHANGED", "A native task's extra-directory approval changed.",
        "Resume the task with the current workspace approvals.");
    }
  }

  listForWorkspace(workspaceId: string): readonly ExtraDirectoryRecord[] {
    return this.list().filter((entry) => entry.workspaceId === workspaceId);
  }

  resolveSelection(targetId: string, ids: readonly string[] | undefined): readonly ExtraDirectoryRecord[] {
    const available = this.#native(targetId);
    if (ids === undefined) return available;
    const byId = new Map(available.map((entry) => [entry.id, entry]));
    const seen = new Set<string>();
    return ids.map((rawId) => {
      const id = requiredId(rawId);
      if (seen.has(id)) {
        throw directoryError(
          "EXTRA_DIRECTORY_DUPLICATE_SELECTION",
          "An extra directory was selected more than once.",
          "Remove duplicate extra-directory IDs and retry."
        );
      }
      seen.add(id);
      const entry = byId.get(id);
      if (entry === undefined) {
        throw directoryError(
          "EXTRA_DIRECTORY_NOT_APPROVED",
          "A selected extra directory is not approved for this workspace.",
          "Refresh the workspace and select only its approved directories."
        );
      }
      return entry;
    });
  }

  private requireWorkspace(workspaceId: string): StoredTarget {
    const normalized = workspaceId.trim();
    if (normalized === "") {
      throw directoryError("EXTRA_DIRECTORY_WORKSPACE_REQUIRED", "Workspace ID is required.", "Select a workspace and retry.");
    }
    const target = this.store.listTargets().find((candidate) => workspaceIdForTarget(candidate) === normalized);
    if (target === undefined) {
      throw directoryError(
        "EXTRA_DIRECTORY_WORKSPACE_NOT_FOUND",
        "The workspace does not exist on this service node.",
        "Refresh targets and select an existing workspace."
      );
    }
    return target;
  }
}

async function canonicalDirectory(rawPath: string): Promise<string> {
  const windows = process.platform === "win32";
  const candidate = windows ? rawPath.replaceAll("/", "\\") : rawPath;
  const normalized = resolve(candidate);
  // An extra-directory grant belongs to the reviewed spelling. Normalizing a
  // padded name or a parent component could silently grant a different tree.
  if (candidate !== candidate.trim() || candidate.length > 4096 || /[\p{C}\p{Zl}\p{Zp}]/u.test(candidate)
    || isAbsolute(candidate) && (candidate !== normalized || (windows ? win32 : posix).dirname(normalized) === normalized)
    || windows && isAbsolute(candidate) && (!/^[a-z]:\\/iu.test(candidate) || candidate.slice(2).includes(":")
      || candidate.split("\\").some(part => part.trimEnd() !== part))) {
    throw directoryError(
      "EXTRA_DIRECTORY_ALIAS_DENIED",
      "This path does not identify a canonical extra directory.",
      "Choose the exact absolute directory path without leading or trailing whitespace."
    );
  }
  if (!isAbsolute(candidate)) {
    throw directoryError(
      "EXTRA_DIRECTORY_PATH_NOT_ABSOLUTE",
      "An extra directory must be an absolute service-node path.",
      "Choose the directory on the service node and retry with its absolute path."
    );
  }
  let info;
  try {
    info = await lstat(normalized);
  } catch (cause) {
    throw directoryError(
      "EXTRA_DIRECTORY_UNAVAILABLE",
      "The extra directory is unavailable on the service node.",
      "Restore the directory and retry.",
      cause
    );
  }
  if (!info.isDirectory() || info.isSymbolicLink()) {
    throw directoryError(
      "EXTRA_DIRECTORY_UNSAFE_TYPE",
      "An extra directory must be a regular directory, not a symlink, junction, file, or special node.",
      "Choose a canonical regular directory."
    );
  }
  let canonical: string;
  try {
    canonical = await realpath(normalized);
  } catch (cause) {
    throw directoryError(
      "EXTRA_DIRECTORY_RESOLUTION_FAILED",
      "The extra directory could not be resolved safely.",
      "Repair path aliases and retry with the canonical directory.",
      cause
    );
  }
  if (!samePath(normalized, canonical)) {
    throw directoryError(
      "EXTRA_DIRECTORY_ALIAS_DENIED",
      "The extra directory path contains a symlink, junction, or non-canonical alias.",
      "Retry with the canonical regular directory path."
    );
  }
  return canonical;
}

function parseSetting(setting: SettingRecord): ExtraDirectoryRecord | undefined {
  if (!isRecord(setting.value)) return undefined;
  const value = setting.value;
  const id = typeof value["id"] === "string" ? value["id"] : undefined;
  const workspaceId = typeof value["workspaceId"] === "string" ? value["workspaceId"] : undefined;
  const targetId = typeof value["targetId"] === "string" ? value["targetId"] : undefined;
  const path = typeof value["path"] === "string" ? value["path"] : undefined;
  const access = value["access"] === "read_only" || value["access"] === "read_write" ? value["access"] : undefined;
  const approvedAt = typeof value["approvedAt"] === "number" && Number.isSafeInteger(value["approvedAt"])
    ? value["approvedAt"]
    : undefined;
  if (
    id === undefined || workspaceId === undefined || targetId === undefined || path === undefined ||
    access === undefined || approvedAt === undefined || value["approved"] !== true ||
    setting.scopeId !== targetId || setting.key !== `${SETTING_PREFIX}${id}` ||
    !isAbsolute(path) || resolve(path) !== path
  ) return undefined;
  return {
    id,
    workspaceId,
    targetId,
    path,
    access,
    approved: true,
    approvedAt,
    updatedAt: setting.updatedAt,
    revision: setting.revision
  };
}

function fromSetting(setting: SettingRecord<PersistedExtraDirectory>, value: PersistedExtraDirectory): ExtraDirectoryRecord {
  return { ...value, updatedAt: setting.updatedAt, revision: setting.revision };
}

function workspaceIdForTarget(target: StoredTarget): string {
  if (isRecord(target.metadata) && typeof target.metadata["workspaceId"] === "string" && target.metadata["workspaceId"].trim() !== "") {
    return target.metadata["workspaceId"];
  }
  return target.descriptor.id;
}

function stableDirectoryId(targetId: string, path: string): string {
  return `extra-${createHash("sha256").update(targetId).update("\0").update(normalizedPathKey(path)).digest("hex").slice(0, 24)}`;
}

function requiredId(value: string): string {
  const normalized = value.trim();
  if (!/^extra-[a-f0-9]{24}$/.test(normalized)) {
    throw directoryError(
      "EXTRA_DIRECTORY_ID_INVALID",
      "The extra-directory ID is invalid.",
      "Refresh the workspace snapshot and retry with an authoritative ID."
    );
  }
  return normalized;
}

function normalizedPathKey(path: string): string {
  const normalized = resolve(path);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function samePath(left: string, right: string): boolean {
  return normalizedPathKey(left) === normalizedPathKey(right);
}

function directoryError(code: string, message: string, recovery: string, cause?: unknown): JokoError {
  return new JokoError({
    code,
    message,
    phase: "workspace",
    retryable: false,
    stateMayHaveChanged: false,
    recovery
  }, cause === undefined ? undefined : { cause });
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
