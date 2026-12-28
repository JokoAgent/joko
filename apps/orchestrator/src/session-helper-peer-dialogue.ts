import { randomUUID } from "node:crypto";
import { mkdir, readdir } from "node:fs/promises";
import { resolve } from "node:path";
import type { OperationalStore, StoredTarget } from "@joko/store";
import { assertCanonicalDirectory, moveManagedWorkspaceToTrash, sameDirectory } from "./managed-workspace-trash.js";
import { SessionHelperError } from "./session-helper-error.js";
import type { SessionHost } from "./session-host.js";
import type { WorkspaceService } from "./workspace-service.js";

export interface ManagedDialogues {
  readonly root: string;
  readonly workspaces: () => Pick<WorkspaceService, "register" | "unregister"> | undefined;
}

// Omission never means the caller's project, a process cwd, or an upgrade of
// an existing target. Allocate only after consuming the original delivery.
export async function provisionPeerDialogue(store: OperationalStore, services: ManagedDialogues, backendId: string,
  operationId: string, validate: SessionHost["validateTarget"], guard: () => void) {
  const prepared = await prepareManagedDialogue(store, services, backendId, operationId, validate, guard);
  try {
    return { target: prepared.commit(), discard: prepared.discard };
  } catch (error) {
    await prepared.discard();
    throw error;
  }
}

// Imports publish the Target in the same transaction as the first Session.
// Until then only the allocating operation can use this private directory.
export async function prepareManagedDialogue(store: OperationalStore, services: ManagedDialogues, backendId: string,
  operationId: string, validate: SessionHost["validateTarget"], guard: () => void) {
  const changed = () => new SessionHelperError("PRECONDITION_FAILED", "The new dialogue workspace changed.");
  const managedRoot = services.root;
  const workspaces = services.workspaces();
  if (!workspaces) throw new SessionHelperError("HOST_NOT_READY", "The dialogue workspace service is unavailable.");
  const id = "target-" + randomUUID(), workspaceId = "workspace-" + randomUUID();
  const workspaceRoot = resolve(managedRoot, id);
  const target = { id, backendId, workspaceRoot, displayName: "New dialogue", managed: true, trusted: true };
  guard();
  await mkdir(managedRoot, { recursive: true, mode: 0o700 });
  const root = await assertCanonicalDirectory(managedRoot, "Managed workspace root");
  guard();
  await mkdir(workspaceRoot, { mode: 0o700 });
  const directory = await assertCanonicalDirectory(workspaceRoot, "New dialogue");
  let registered = false;
  let stored: StoredTarget | undefined;
  const discard = async () => {
    const current = store.findTarget(id);
    if (current) {
      // After admission the workspace belongs to the task, even if its
      // receipt was lost. Never retire a workspace another action adopted.
      if (!stored || current.revision !== stored.revision ||
        store.listSessions({ targetId: id, includeArchived: true, includeDeleted: true, excludeHidden: false }).length) return;
      stored = store.upsertTarget({ ...target, trusted: false }, { workspaceId, state: "archived",
        deletedAt: Date.now(), deletionReason: "Dialogue creation was not admitted", deletionOperationId: operationId });
    }
    if (registered) workspaces.unregister(workspaceId);
    const expectedRevision = current ? stored?.revision : undefined;
    if (!sameDirectory(root, await assertCanonicalDirectory(managedRoot, "Managed workspace root"))) throw changed();
    await moveManagedWorkspaceToTrash({ managedRoot, workspaceRoot, targetId: id, operationId,
      beforeMove: current => {
        if (!sameDirectory(directory, current) || store.findTarget(id)?.revision !== expectedRevision) throw changed();
      }
    });
  };
  const assertCurrent = () => {
    guard();
    if (store.findTarget(id) || services.workspaces() !== workspaces) throw changed();
  };
  const verify = async () => {
    if (!sameDirectory(root, await assertCanonicalDirectory(managedRoot, "Managed workspace root"))
      || !sameDirectory(directory, await assertCanonicalDirectory(workspaceRoot, "New dialogue"))
      || (await readdir(workspaceRoot)).length) throw changed();
    assertCurrent();
  };
  try {
    await verify();
    await validate(target);
    await verify();
    registered = true;
    await workspaces.register({ id: workspaceId, root: workspaceRoot, displayName: target.displayName, trusted: true });
    await verify();
    return { descriptor: target, workspaceId, directory, verify, discard, commit() {
      assertCurrent();
      stored = store.upsertTarget(target, { workspaceId });
      return stored;
    } };
  } catch (error) {
    await discard();
    throw error;
  }
}
