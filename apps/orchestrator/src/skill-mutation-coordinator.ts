import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";

import {
  acquireCrossProcessFileLocksSync,
  type SyncCrossProcessLockOptions
} from "./cross-process-file-lock.js";

const WORKSPACE_SLOT_PREFIX = "workspace-slot:";

export interface SkillMutationLease {
  readonly id: string;
  readonly keys: readonly string[];
  readonly assertActive: () => void;
  readonly release: () => void;
}

export interface SkillMutationCoordinatorOptions extends SyncCrossProcessLockOptions {
  /** Optional directory for sorted cross-process `.lock` files keyed by skill mutation ownership key. */
  readonly lockDirectory?: string;
  /** Shared by local service profiles which may write the same project files. */
  readonly workspaceLockDirectory?: string;
}

/**
 * Fail-fast ownership shared by every Skill content writer, backed by sorted
 * cross-process `.lock` files when `lockDirectory` is configured.
 * Resource/Target revisions and durable filesystem journals remain the final
 * authority; this coordinator prevents two valid preparations (in-process or
 * across processes) from racing the same install slot before either reaches
 * that boundary.
 */
export class SkillMutationCoordinator {
  readonly #holders = new Map<string, { readonly id: string; readonly token: symbol }>();
  readonly #lockDirectory: string | undefined;
  readonly #workspaceLockDirectory: string | undefined;
  readonly #lockOptions: SyncCrossProcessLockOptions;

  constructor(options: SkillMutationCoordinatorOptions = {}) {
    this.#lockDirectory = options.lockDirectory;
    this.#workspaceLockDirectory = options.workspaceLockDirectory ?? options.lockDirectory;
    this.#lockOptions = {
      ...(options.staleMs === undefined ? {} : { staleMs: options.staleMs }),
      ...(options.heartbeatMs === undefined ? {} : { heartbeatMs: options.heartbeatMs }),
      ...(options.now === undefined ? {} : { now: options.now }),
      ...(options.isPidAlive === undefined ? {} : { isPidAlive: options.isPidAlive })
    };
  }

  acquire(keys: readonly string[]): SkillMutationLease | undefined {
    const normalized = skillMutationKeys(keys);
    if (normalized.length === 0) throw new Error("Skill mutation requires at least one ownership key.");
    if (normalized.some((key) => this.#holders.has(key))) return undefined;

    const lockPaths = normalized.flatMap(key => {
      const directory = key.startsWith(WORKSPACE_SLOT_PREFIX) ? this.#workspaceLockDirectory : this.#lockDirectory;
      return directory === undefined ? [] : [join(directory, `${createHash("sha256").update(key, "utf8").digest("hex")}.lock`)];
    });
    const fileLocks = acquireCrossProcessFileLocksSync(lockPaths, this.#lockOptions);
    if (fileLocks === undefined) return undefined;

    const id = `skill_mutation_${randomUUID().replaceAll("-", "")}`;
    const token = Symbol(id);
    for (const key of normalized) this.#holders.set(key, { id, token });
    let active = true;
    return Object.freeze({
      id,
      keys: normalized,
      assertActive: () => {
        if (!active || normalized.some((key) => this.#holders.get(key)?.token !== token) || !fileLocks.isHeld()) {
          throw new Error("Skill mutation lease is no longer active.");
        }
      },
      release: () => {
        if (!active) return;
        active = false;
        for (const key of normalized) {
          if (this.#holders.get(key)?.token === token) this.#holders.delete(key);
        }
        fileLocks.release();
      }
    });
  }
}

export function skillMutationKeys(keys: readonly string[]): readonly string[] {
  return [...new Set(keys.map((key) => {
    const value = key.trim().toLocaleLowerCase("en-US");
    if (value.length === 0 || value.length > 1024 || /[\u0000-\u001f\u007f]/u.test(value)) {
      throw new Error("Skill mutation ownership key is invalid.");
    }
    return value;
  }))].sort((left, right) => left.localeCompare(right, "en"));
}

export function skillResourceMutationKey(resourceId: string): string {
  return `resource:${resourceId}`;
}

export function skillWorkspaceSlotMutationKey(canonicalPath: string): string {
  const identity = process.platform === "win32" ? canonicalPath.toLocaleLowerCase("en-US") : canonicalPath;
  return WORKSPACE_SLOT_PREFIX + createHash("sha256").update(identity, "utf8").digest("hex");
}

export function skillInstallSlotMutationKey(input: {
  readonly backendId: string;
  readonly targetId?: string;
  readonly scope: "global" | "project";
  readonly parentKey?: string;
  readonly name: string;
}): string {
  const owner = input.scope === "global" ? "global" : `project:${input.targetId ?? ""}`;
  return `slot:${input.backendId}:${owner}:${input.parentKey ?? ""}:${input.name}`;
}
