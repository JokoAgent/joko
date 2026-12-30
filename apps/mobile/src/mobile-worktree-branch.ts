import { Code, ConnectError } from "@connectrpc/connect";
import type { WorktreeBranchStatus, WorktreeBranchSyncOperation } from "@joko/contracts";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import type { MobilePlainStorageDriver } from "./connection-storage";

export interface MobileBranchRpc {
  status(sourceRef: string, signal: AbortSignal): Promise<WorktreeBranchStatus | undefined>;
  sync(sourceRef: string, expectedRevision: string, operationId: string, signal: AbortSignal): Promise<WorktreeBranchSyncOperation | undefined>;
  operation(operationId: string, signal: AbortSignal): Promise<WorktreeBranchSyncOperation | undefined>;
}

export interface MobileBranchObservation {
  readonly status?: WorktreeBranchStatus;
  readonly pending?: boolean;
  readonly unknown?: boolean;
  readonly updated?: number;
  readonly failed?: boolean;
}

export interface MobileBranchSync {
  readonly ownerKey: string;
  read(signal: AbortSignal): Promise<MobileBranchObservation>;
  sync(status: WorktreeBranchStatus, signal: AbortSignal): Promise<MobileBranchObservation>;
}

const rejectedBeforeStart = new Set([Code.InvalidArgument, Code.FailedPrecondition, Code.Aborted, Code.ResourceExhausted,
  Code.PermissionDenied, Code.Unauthenticated, Code.NotFound, Code.Unimplemented]);
const revision = /^[0-9a-f]{64}$/u;
const operation = /^[A-Za-z0-9_-]{8,128}$/u;
const blocked = new Set(["no-remote", "missing-remote", "not-local", "multiple-checkouts", "diverged", "conflict", "changed"]);

function checkedStatus(value: WorktreeBranchStatus | undefined, ref: string): WorktreeBranchStatus {
  if (!value || !value.branch || !revision.test(value.revision)
    || value.remoteOnly !== ref.startsWith("refs/remotes/") || (value.remoteOnly ? value.branch : `refs/heads/${value.branch}`) !== ref
    || value.blocked !== undefined && !blocked.has(value.blocked)) throw new Error("Invalid branch observation.");
  return value;
}

/** The durable key survives a reconnect to the same pairing. Each live
 * controller, including an outstanding read, belongs to one connection epoch. */
export function mobileWorktreeBranch(input: {
  readonly rpc: MobileBranchRpc;
  readonly driver: MobilePlainStorageDriver;
  readonly scope: string;
  readonly ownerKey: string;
  readonly sourceRef: string;
  readonly lifetime: AbortSignal;
  readonly current: () => boolean;
  readonly newId: () => string;
  readonly writes: Set<string>;
}): MobileBranchSync {
  const { rpc, sourceRef, driver, writes } = input;
  const scope = bytesToHex(sha256(new TextEncoder().encode(JSON.stringify([input.scope, sourceRef]))));
  const key = "joko.mobile.branch-sync.v1." + scope;
  const check = (signal: AbortSignal) => {
    signal.throwIfAborted();
    if (!input.current()) throw new Error("The original branch or project is no longer available.");
  };
  const clear = async (saved: string) => {
    if (await driver.getItem(key) === saved) await driver.removeItem(key);
  };
  const adopt = async (value: WorktreeBranchSyncOperation | undefined, id: string, saved: string, signal: AbortSignal): Promise<MobileBranchObservation> => {
    check(signal);
    if (!value || value.operationId !== id || value.pending && value.unknown) throw new Error("Invalid branch sync receipt.");
    if (value.pending || value.unknown) return value.pending ? { pending: true } : { unknown: true };
    const status = checkedStatus(value.status, sourceRef);
    await clear(saved);
    check(signal);
    return { status, updated: value.updated, failed: !!value.errorCode };
  };
  return {
    ownerKey: JSON.stringify([input.ownerKey, sourceRef]),
    async read(caller) {
      const signal = AbortSignal.any([input.lifetime, caller]);
      check(signal);
      const saved = await driver.getItem(key);
      check(signal);
      if (writes.has(key)) return { pending: true };
      if (saved === null) {
        const status = await rpc.status(sourceRef, signal);
        check(signal);
        return { status: checkedStatus(status, sourceRef) };
      }
      const entry = JSON.parse(saved) as { scope: string; id: string; expectedRevision: string };
      if (entry?.scope !== scope || !operation.test(entry.id) || !revision.test(entry.expectedRevision)) {
        throw new Error("Invalid saved branch operation.");
      }
      try { return await adopt(await rpc.operation(entry.id, signal), entry.id, saved, signal); }
      catch { check(signal); return { unknown: true }; }
    },
    async sync(status, caller) {
      const signal = AbortSignal.any([input.lifetime, caller]);
      check(signal);
      if (checkedStatus(status, sourceRef).blocked || writes.has(key)) throw new Error("This branch cannot be synchronized.");
      const id = input.newId();
      if (!operation.test(id)) throw new Error("Invalid branch operation ID.");
      const saved = JSON.stringify({ scope, id, expectedRevision: status.revision });
      writes.add(key);
      try {
        if (await driver.getItem(key) !== null) throw new Error("Check the previous branch operation.");
        check(signal);
        await driver.setItem(key, saved);
        try {
          if (await driver.getItem(key) !== saved) throw new Error("Could not retain the branch operation.");
          check(signal);
        } catch (error) {
          await clear(saved);
          throw error;
        }
        let value: WorktreeBranchSyncOperation | undefined;
        try { value = await rpc.sync(sourceRef, status.revision, id, signal); }
        catch (error) {
          if (rejectedBeforeStart.has(ConnectError.from(error).code)) {
            await clear(saved);
            throw error;
          }
          check(signal);
          return { unknown: true };
        }
        return await adopt(value, id, saved, signal);
      } finally { writes.delete(key); }
    }
  };
}
