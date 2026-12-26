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
  return store.completePeerHistoryOperation(id, hash, authority.id, authority.assertCurrent, commit);
}
