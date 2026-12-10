import { create, toBinary } from "@bufbuild/protobuf";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import {
  EntityKind, NativeSessionPlacement, OperationMutationSchema, OperationState, PermissionMode,
  type NativeSessionCandidate, type Operation, type OperationMutation, type Target
} from "@joko/contracts";

export interface MobileNativeSessionBrowser {
  readonly ownerKey: string;
  readonly canAttach: boolean;
  list(signal: AbortSignal): Promise<readonly NativeSessionCandidate[]>;
  open(candidate: NativeSessionCandidate, signal: AbortSignal): Promise<string>;
}

export interface NativeAttachReceipt {
  readonly ownerDigest: string;
  readonly referenceDigest: string;
  readonly requestDigest: string;
  readonly displayName: string;
}

export function nativeReferenceDigest(reference: string): string {
  return bytesToHex(sha256(new TextEncoder().encode(reference)));
}

export function nativeAttachMutation(target: Target, reference: string, displayName: string): OperationMutation {
  return create(OperationMutationSchema, {
    preconditions: [{ entity: { kind: EntityKind.TARGET, id: target.targetId }, expectedRevision: target.version!.revision! }],
    payload: { case: "createSession", value: {
      backendId: target.backendId, targetId: target.targetId, displayName,
      nativeStart: { kind: { case: "attach", value: { opaqueNativeReference: reference } } },
      permissionMode: PermissionMode.ASK, initialPlacement: NativeSessionPlacement.PROJECT
    } }
  });
}

export function nativeAttachDigest(mutation: OperationMutation): string {
  return bytesToHex(sha256(toBinary(OperationMutationSchema, mutation)));
}

export function nativeAttachReceiptMatches(operation: Operation, digest: string | undefined): boolean {
  const mutation = operation.mutation;
  if (!mutation || mutation.payload.case !== "createSession" || mutation.payload.value.nativeStart?.kind.case !== "attach"
    || nativeAttachDigest(mutation) !== digest) return false;
  if (operation.state !== OperationState.SUCCEEDED) return true;
  const result = operation.result?.payload;
  return result?.case === "session" && !!result.value.sessionId && result.value.targetId === mutation.payload.value.targetId
    && result.value.backendId === mutation.payload.value.backendId && (result.value.nativeBinding?.runtimeGeneration ?? 0n) > 0n;
}
