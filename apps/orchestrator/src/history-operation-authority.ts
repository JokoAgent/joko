import { AuthorizationError, operationBodyHash, type ConnectionRecord, type OperationalStore, type OperationInput } from "@joko/store";
import type { PeerTaskOrigin } from "./task-control-peer.js";

export const historyScopeDigest = (parts: readonly string[]) => operationBodyHash(parts).slice("sha256:".length);

/** Only constructed from the authenticated task-control port. A paired
 * service has no bearer connection on this host and must never borrow one. */
export class PeerHistoryAuthority {
  readonly id: string;
  readonly assertCurrent: () => void;
  readonly #controller: string;

  constructor(origin: PeerTaskOrigin, ownerScope: string, assertCurrent: () => void) {
    if (!origin.serverId || !origin.controllerDeviceId || !/^[a-f0-9]{64}$/u.test(ownerScope)) {
      throw new AuthorizationError("The original task controller is unavailable.");
    }
    this.#controller = historyScopeDigest([origin.serverId, origin.controllerDeviceId]);
    this.id = historyScopeDigest(["peer-history.v1", this.#controller, ownerScope]);
    this.assertCurrent = () => { origin.signal.throwIfAborted(); assertCurrent(); };
  }

  forkId(uuid: string): string {
    return "peer-fork-" + historyScopeDigest([this.#controller, uuid]);
  }
}

/** Issued after consuming one reviewed, route-bound delete token. It cannot
 * authorize forks, rewinds, native history adoption or a second deletion. */
export class PeerDeletionAuthority extends PeerHistoryAuthority {
  readonly operationId: string;
  readonly body: { readonly sessionId: string; readonly peerHistoryOwner: string; readonly peerDeleteToken: string };

  constructor(origin: PeerTaskOrigin, ownerScope: string, assertCurrent: () => void, sessionId: string, token: string) {
    super(origin, ownerScope, assertCurrent);
    const peerDeleteToken = historyScopeDigest([this.id, sessionId, token]);
    this.operationId = "peer-delete-" + peerDeleteToken;
    this.body = Object.freeze({ sessionId, peerHistoryOwner: this.id, peerDeleteToken });
  }
}

export type HistoryAuthority = ConnectionRecord | PeerHistoryAuthority;

export function assertHistoryAuthority(store: OperationalStore, authority: HistoryAuthority): void {
  if (authority instanceof PeerHistoryAuthority) authority.assertCurrent();
  else store.authorizeConnection(authority.id, authority.authKeyDigest);
}

export function claimHistoryEffect<T>(store: OperationalStore, authority: HistoryAuthority, input: OperationInput,
  validate?: (store: OperationalStore) => void) {
  if (!(authority instanceof PeerHistoryAuthority)) {
    return store.claimAuthorizedDeferredEffectOperation<T>(authority.id, authority.authKeyDigest, input, validate);
  }
  authority.assertCurrent();
  if (authority instanceof PeerDeletionAuthority) {
    if (input.kind !== "deleteSession" || input.id !== authority.operationId || input.body !== authority.body) {
      throw new AuthorizationError("The original confirmed task deletion is required.");
    }
    return store.claimDeferredEffectOperation<T>(input, current => { authority.assertCurrent(); validate?.(current); });
  }
  if (!input.body || typeof input.body !== "object" || !("peerHistoryOwner" in input.body) || input.body.peerHistoryOwner !== authority.id
    || !["forkSession", "fork_session", "fork_history_session", "navigateSessionBranch", "abortRun"].includes(input.kind)) {
    throw new AuthorizationError("The operation does not belong to this task controller.");
  }
  return store.claimDeferredEffectOperation<T>(input, current => { authority.assertCurrent(); validate?.(current); });
}

export function completeHistoryEffect<T>(store: OperationalStore, authority: HistoryAuthority, id: string, hash: string,
  commit: (store: OperationalStore) => T) {
  if (!(authority instanceof PeerHistoryAuthority)) {
    return store.completeAuthorizedDeferredEffectOperation(authority.id, authority.authKeyDigest, id, hash, commit);
  }
  if (authority instanceof PeerDeletionAuthority) {
    authority.assertCurrent();
    const cleanup = store.getSessionLifecycleCleanup(id);
    if (id !== authority.operationId || hash !== operationBodyHash(authority.body) || store.getOperation(id).kind !== "deleteSession"
      || cleanup.sessionId !== authority.body.sessionId || cleanup.disposition !== "delete" || cleanup.deleteNativeSession || cleanup.deleteArtifacts) {
      throw new AuthorizationError("The original confirmed task deletion is required.");
    }
    return store.completeDeferredEffectOperation(id, hash, commit);
  }
  return store.completePeerHistoryOperation(id, hash, authority.id, authority.assertCurrent, commit);
}
