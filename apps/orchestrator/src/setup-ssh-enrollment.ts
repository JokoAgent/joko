import { createHash } from "node:crypto";
import { create } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import { SetupSshEnrollmentSchema, SetupSshEnrollmentState as State } from "@joko/contracts";
import { isRemoteSshError, sshPublicKeyIdentity } from "@joko/remote-ssh";
import type { OperationalStore, RemoteHostRecord } from "@joko/store";
import { toProtoTimestamp } from "./proto-mapper.js";
import type { RemoteHostRegistry } from "./remote-host-registry.js";

const SCOPE = "setup-ssh-enrollment";
const LIFETIME_MS = 15 * 60_000;
const MAX_ACTIVE = 64;
const INSTALL = "set -eu\n"
  + "IFS= read -r identity\n"
  + "umask 077\n"
  + "test ! -L \"$HOME/.ssh\"\n"
  + "mkdir -p \"$HOME/.ssh\"\n"
  + "file=\"$HOME/.ssh/authorized_keys\"\n"
  + "test ! -L \"$file\"\n"
  + "test ! -e \"$file\" || test -f \"$file\"\n"
  + "touch \"$file\"\n"
  + "chmod 600 \"$file\"\n"
  + "if ! grep -Fxq -- \"$identity\" \"$file\"; then printf '%s\\n' \"$identity\" >> \"$file\"; fi\n";

export interface SetupSshRequester {
  readonly connectionId: string;
  readonly authKeyDigest: string;
  readonly localDesktop: boolean;
}

interface Enrollment {
  id: string;
  connectionId: string;
  requesterAuthKeyDigest: string;
  targetId: string;
  hostId: string;
  sourceRevision: string;
  hostname: string;
  port: number;
  user: string;
  hostFingerprint: string;
  hostWitness: string;
  requesterDeviceName: string;
  identity: string;
  keyFingerprint: string;
  state: State;
  expiresAt: number;
}

function witness(host: RemoteHostRecord): string {
  return createHash("sha256").update(JSON.stringify([host.targetId, host.id, host.hostname, host.port, host.user,
    host.trust?.algorithm, host.trust?.fingerprint, host.authenticationMode, host.credentialReferenceId, host.nodeKey])).digest("hex");
}

function sameRequester(row: Enrollment, actor: SetupSshRequester): boolean {
  return row.connectionId === actor.connectionId && row.requesterAuthKeyDigest === actor.authKeyDigest;
}

export class SetupSshEnrollmentOwner {
  readonly #active = new Set<string>();
  constructor(private readonly store: OperationalStore, private readonly hosts: RemoteHostRegistry, private readonly now = Date.now) {}

  request(actor: SetupSshRequester, input: { id: string; targetId: string; hostId: string; expectedRevision: bigint; publicKey: string }) {
    let publicKey: ReturnType<typeof sshPublicKeyIdentity>;
    try { publicKey = sshPublicKeyIdentity(input.publicKey); }
    catch { throw new ConnectError("Choose a valid OpenSSH public key.", Code.InvalidArgument); }
    const request = this.store.transaction(store => {
      const owner = store.authorizeConnection(actor.connectionId, actor.authKeyDigest);
      const existing = this.#find(input.id);
      if (existing) {
        if (!sameRequester(existing, actor)) throw new ConnectError("The enrollment belongs to another connection.", Code.PermissionDenied);
        if (existing.targetId !== input.targetId || existing.hostId !== input.hostId || existing.sourceRevision !== input.expectedRevision.toString()
          || existing.identity !== publicKey.identity) throw new ConnectError("The original enrollment request changed.", Code.AlreadyExists);
        return existing;
      }
      const now = this.now();
      const rows = store.listSettings("service", SCOPE);
      for (const row of rows) {
        if ((row.value as Enrollment).expiresAt + 24 * 60 * 60_000 < now) store.deleteSetting("service", SCOPE, row.key);
      }
      if (rows.filter(row => (row.value as Enrollment).expiresAt > now).length >= MAX_ACTIVE) {
        throw new ConnectError("The source SSH enrollment queue is full.", Code.ResourceExhausted);
      }
      const host = this.hosts.get(input.targetId, input.hostId);
      if (host.revision !== input.expectedRevision || !host.trust || !this.hosts.capabilities().commandExecution
        || !this.hosts.portableSetupHosts().some(row => row.sourceTargetId === host.targetId && row.hostId === host.id)) {
        throw new ConnectError("The source SSH host or its verified fingerprint changed.", Code.FailedPrecondition);
      }
      const device = store.getDevice(owner.deviceId);
      const next = { id: input.id, connectionId: actor.connectionId, requesterAuthKeyDigest: actor.authKeyDigest, targetId: host.targetId, hostId: host.id,
        sourceRevision: host.revision.toString(), hostname: host.hostname, port: host.port, user: host.user, hostFingerprint: host.trust.fingerprint,
        hostWitness: witness(host), requesterDeviceName: device.name, identity: publicKey.identity, keyFingerprint: publicKey.fingerprint,
        state: State.PENDING, expiresAt: now + LIFETIME_MS } satisfies Enrollment;
      this.#write(next);
      return next;
    });
    return this.#project(request);
  }

  read(actor: SetupSshRequester, id: string) {
    this.store.authorizeConnection(actor.connectionId, actor.authKeyDigest);
    const row = this.#require(id);
    if (!actor.localDesktop && !sameRequester(row, actor)) throw new ConnectError("The enrollment belongs to another connection.", Code.PermissionDenied);
    return this.#project(row);
  }

  list(actor: SetupSshRequester, targetId: string) {
    this.store.authorizeConnection(actor.connectionId, actor.authKeyDigest);
    return this.store.listSettings("service", SCOPE).map(row => row.value as Enrollment)
      .filter(row => row.targetId === targetId && row.expiresAt > this.now()
        && (actor.localDesktop ? [State.PENDING, State.RUNNING, State.OUTCOME_UNKNOWN, State.FAILED].includes(row.state)
          : sameRequester(row, actor)))
      .map(row => this.#project(row));
  }

  async resolve(actor: SetupSshRequester, id: string, approve: boolean, signal: AbortSignal) {
    this.#assertDesktop(actor);
    const request = this.#require(id);
    const state = this.#state(request);
    if ([State.SUCCEEDED, State.DENIED, State.EXPIRED].includes(state)) return this.#project(request);
    if (this.#active.has(id)) throw new ConnectError("The original enrollment is in progress.", Code.Aborted);
    if (!approve) {
      const denied = { ...request, state: State.DENIED };
      this.#write(denied);
      return this.#project(denied);
    }
    const assertCurrent = () => {
      signal.throwIfAborted(); this.#assertDesktop(actor);
      this.store.authorizeConnection(request.connectionId, request.requesterAuthKeyDigest);
      if (this.now() >= request.expiresAt || witness(this.hosts.get(request.targetId, request.hostId)) !== request.hostWitness
        || !this.hosts.portableSetupHosts().some(row => row.sourceTargetId === request.targetId && row.hostId === request.hostId)) {
        throw new ConnectError("The original SSH host or enrollment authorization changed.", Code.FailedPrecondition);
      }
    };
    assertCurrent();
    this.#write({ ...request, state: State.RUNNING });
    this.#active.add(id);
    try {
      const outcome = await this.hosts.execute(request.targetId, request.hostId, {
        command: INSTALL, input: request.identity + "\n", timeoutMs: 20_000, signal
      }, assertCurrent);
      const settled = { ...request, state: outcome.result.exitCode === 0 && !outcome.result.outputCapped ? State.SUCCEEDED : State.FAILED };
      this.#write(settled);
      return this.#project(settled);
    } catch (error) {
      const failed = { ...request, state: isRemoteSshError(error) && ["HOST_KEY_CHANGED", "AUTHENTICATION_FAILED"].includes(error.code)
        ? State.FAILED : State.OUTCOME_UNKNOWN };
      this.#write(failed);
      return this.#project(failed);
    } finally { this.#active.delete(id); }
  }

  #find(id: string) { return this.store.findSetting<Enrollment>("service", SCOPE, id)?.value; }
  #require(id: string): Enrollment {
    const row = this.#find(id);
    if (!row) throw new ConnectError("SSH enrollment was not found.", Code.NotFound);
    return row;
  }
  #write(row: Enrollment) { this.store.setSetting("service", SCOPE, row.id, row); }
  #assertDesktop(actor: SetupSshRequester) {
    if (!actor.localDesktop) throw new ConnectError("Approve this enrollment on the source Desktop.", Code.PermissionDenied);
    this.store.authorizeConnection(actor.connectionId, actor.authKeyDigest);
  }
  #state(row: Enrollment) {
    if (row.state === State.SUCCEEDED || row.state === State.DENIED) return row.state;
    if (row.expiresAt <= this.now()) return State.EXPIRED;
    return row.state === State.RUNNING && !this.#active.has(row.id) ? State.OUTCOME_UNKNOWN : row.state;
  }
  #project(row: Enrollment) {
    return create(SetupSshEnrollmentSchema, { enrollmentId: row.id, targetId: row.targetId, hostId: row.hostId,
      requesterDeviceName: row.requesterDeviceName, keyFingerprint: row.keyFingerprint, state: this.#state(row), expiresAt: toProtoTimestamp(row.expiresAt),
      hostname: row.hostname, port: row.port, user: row.user, hostFingerprint: row.hostFingerprint });
  }
}
