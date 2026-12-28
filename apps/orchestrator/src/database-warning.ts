import { lstatSync } from "node:fs";
import { create } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import { DatabaseWarningStateSchema, type ControlDatabaseWarningRequest } from "@joko/contracts";
import { AuthorizationError, OperationConflictError, OperationPreviouslyFailedError, type ConnectionRecord, type OperationalStore } from "@joko/store";

const key = "settings.database_warning";
export const DEFAULT_DATABASE_WARNING = Object.freeze({ thresholdGiB: 10, disabled: false });
export interface DatabaseWarningPreferences { thresholdGiB: number; disabled: boolean }
export type DatabaseWarningPatch = Partial<DatabaseWarningPreferences>;

/** Only the server's own database family. No recursive scan, file names or
 * client-supplied paths. An unavailable measurement is different from zero. */
export function measureDatabaseBytes(file: string | undefined): bigint | undefined {
  if (!file || file === ":memory:" || file.startsWith("file:")) return;
  let bytes: bigint | undefined;
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    try {
      const info = lstatSync(file + suffix, { bigint: true });
      if (info.isFile()) bytes = (bytes ?? 0n) + info.size;
    } catch { /* Optional journals can disappear while SQLite checkpoints. */ }
  }
  return bytes;
}

function validPatch(raw: unknown): raw is DatabaseWarningPatch {
  if (typeof raw !== "object" || !raw || Array.isArray(raw)) return false;
  return Object.entries(raw).every(([field, value]) => field === "thresholdGiB"
    ? typeof value === "number" && Number.isFinite(value) && value >= 1 && value <= 1024
    : field === "disabled" && typeof value === "boolean");
}
function overrides({ thresholdGiB, disabled }: DatabaseWarningPreferences): DatabaseWarningPatch {
  return { ...(thresholdGiB !== DEFAULT_DATABASE_WARNING.thresholdGiB && { thresholdGiB }),
    ...(disabled !== DEFAULT_DATABASE_WARNING.disabled && { disabled }) };
}
export function readDatabaseWarning(store: OperationalStore) {
  const saved = store.findSetting<unknown>("service", "orchestrator", key);
  if (saved && !validPatch(saved.value)) return;
  const value = { ...DEFAULT_DATABASE_WARNING, ...saved?.value as DatabaseWarningPatch };
  return { value, overrides: overrides(value), revision: String(saved?.revision ?? 0n) };
}

/** Called inside the same authorized transaction as the operation receipt.
 * Preserve an empty override row on reset to prevent revision ABA. */
export function commitDatabaseWarning(store: OperationalStore, patch: DatabaseWarningPatch | undefined, expected: bigint) {
  if (patch !== undefined && (!validPatch(patch) || !Object.keys(patch).length)) {
    throw new ConnectError("Check the database warning threshold and switch.", Code.InvalidArgument);
  }
  const current = readDatabaseWarning(store);
  if (!current) throw new ConnectError("Database warning settings are unreadable.", Code.FailedPrecondition);
  if (current.revision !== String(expected)) throw new ConnectError("Database warning settings changed.", Code.Aborted);
  store.setSetting("service", "orchestrator", key, patch ? overrides({ ...current.value, ...patch }) : {});
  return readDatabaseWarning(store)!.revision;
}

export function projectDatabaseWarning(store: OperationalStore, databaseBytes: bigint | undefined) {
  const policy = readDatabaseWarning(store);
  return create(DatabaseWarningStateSchema, {
    databaseBytes, revision: BigInt(policy?.revision ?? "0"),
    ...(policy && { settings: { thresholdGib: policy.value.thresholdGiB, disabled: policy.value.disabled } })
  });
}

export function controlDatabaseWarning(store: OperationalStore, owner: ConnectionRecord, request: ControlDatabaseWarningRequest,
  publish: () => void) {
  const { action, requestId, expectedRevision } = request;
  if (!/^[a-zA-Z0-9._:-]{1,160}$/u.test(requestId) || expectedRevision === undefined || !action.case
    || action.case === "reset" && !action.value) throw new ConnectError("Invalid database warning request.", Code.InvalidArgument);
  const patch = action.case === "update" ? {
    ...(action.value.thresholdGib !== undefined && { thresholdGiB: action.value.thresholdGib }),
    ...(action.value.disabled !== undefined && { disabled: action.value.disabled })
  } : undefined;
  if (patch && (!validPatch(patch) || !Object.keys(patch).length)) {
    throw new ConnectError("Invalid database warning settings.", Code.InvalidArgument);
  }
  const body = { generation: String(request.generation), expected: String(expectedRevision), action: action.case, patch };
  try {
    const result = store.runAuthorizedOperation(owner.id, owner.authKeyDigest,
      { id: requestId, kind: "control_database_warning", body }, () => ({
        revision: commitDatabaseWarning(store, patch, expectedRevision)
      }));
    if (!result.replayed) publish();
    return { committedRevision: BigInt(result.value.revision), replayed: result.replayed,
      state: projectDatabaseWarning(store, measureDatabaseBytes(store.filePath)) };
  } catch (error) {
    if (error instanceof AuthorizationError) throw new ConnectError("The original connection is required.", Code.PermissionDenied);
    if (error instanceof OperationPreviouslyFailedError) {
      throw new ConnectError("The previous change failed. Read the database warning settings again.", Code.FailedPrecondition);
    }
    if (error instanceof OperationConflictError) throw new ConnectError("Database warning receipt mismatch.", Code.AlreadyExists);
    throw error;
  }
}
