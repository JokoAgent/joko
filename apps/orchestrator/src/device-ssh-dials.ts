import { randomBytes } from "node:crypto";
import { duplexPair, type Duplex } from "node:stream";
import { Code, ConnectError, type HandlerContext } from "@connectrpc/connect";
import type { AcceptDeviceSshDialRequest, WriteDeviceSshDialRequest } from "@joko/contracts";
import { AgentAuthConnectorFailure } from "@joko/remote-ssh";

export interface SshPeer {
  readonly profileId: string;
  readonly origin: string;
  readonly endpointPublicKey: string;
  readonly transportKind: string;
}
export interface SshDial {
  readonly localDeviceId: string;
  readonly peer: SshPeer;
  readonly peerServerId: string;
  readonly controllerDeviceId: string;
  readonly targetDeviceId: string;
  readonly fingerprint: string;
  readonly hostKey: { algorithm: string; fingerprint: string };
  readonly user: string;
  readonly port: number;
}
interface Owner {
  readonly id: string;
  readonly connectionId: string;
  readonly check: () => void;
}
interface Dial {
  readonly spec: SshDial;
  readonly stop: () => void;
  readonly admit: (name: string) => void;
  readonly relay: Duplex;
  readonly check: () => void;
  owner?: Owner;
  accepted: boolean;
  writing: boolean;
  sequence: bigint;
}

const denied = () => new ConnectError("The original Desktop SSH route retired.", Code.PermissionDenied);

// The private transport and paired credentials belong to Desktop. Keep a
// bounded queue while Desktop starts up. Never reopen an accepted stream.
export class DeviceSshDials {
  readonly #pending = new Map<string, Dial>();
  #notify?: () => void;
  #watcher?: Owner;
  #closed = false;

  close() {
    this.#closed = true;
    for (const dial of this.#pending.values()) dial.stop();
    this.#notify?.();
  }

  open(spec: SshDial, signal: AbortSignal, check: () => void, remember?: (name: string) => void): Promise<Duplex> {
    signal.throwIfAborted();
    check();
    if (this.#closed || this.#pending.size >= 32) throw new AgentAuthConnectorFailure("CONNECTION_FAILED");
    const id = randomBytes(32).toString("base64url");
    const [client, relay] = duplexPair();
    return new Promise((resolve, reject) => {
      const stop = () => {
        if (!this.#pending.delete(id)) return;
        clearTimeout(timer);
        signal.removeEventListener("abort", stop);
        client.destroy();
        relay.destroy();
        reject(new AgentAuthConnectorFailure("CONNECTION_FAILED"));
      };
      const timer = setTimeout(stop, 25_000);
      timer.unref();
      const admit = (name: string) => { remember?.(name); clearTimeout(timer); resolve(client); };
      this.#pending.set(id, { spec, check, stop, admit, relay, accepted: false, writing: false, sequence: 0n });
      signal.addEventListener("abort", stop, { once: true });
      for (const stream of [client, relay]) {
        stream.on("error", stop);
        stream.once("close", stop);
      }
      this.#notify?.();
    });
  }

  async *watch(owner: Owner, context: HandlerContext) {
    owner.check();
    if (this.#watcher || this.#closed) throw denied();
    this.#watcher = owner;
    const wake = () => { this.#notify?.(); };
    context.signal.addEventListener("abort", wake, { once: true });
    try {
      while (!this.#closed && !context.signal.aborted) {
        owner.check();
        const waiting = [...this.#pending].find(([, dial]) => !dial.owner && dial.spec.localDeviceId === owner.id);
        if (!waiting) {
          await new Promise<void>(resolve => { this.#notify = resolve; });
          this.#notify = undefined;
          continue;
        }
        const [dialId, dial] = waiting;
        try { dial.check(); } catch { dial.stop(); continue; }
        dial.owner = owner;
        const { localDeviceId: _, ...spec } = dial.spec;
        yield { dialId, ...spec };
      }
    } finally {
      context.signal.removeEventListener("abort", wake);
      this.#watcher = undefined;
      for (const dial of this.#pending.values()) if (dial.owner === owner && !dial.accepted) dial.stop();
    }
  }

  #get(owner: Owner, id: string) {
    owner.check();
    const dial = this.#pending.get(id);
    if (!dial || dial.owner?.connectionId !== owner.connectionId || dial.spec.localDeviceId !== owner.id) throw denied();
    try { dial.check(); } catch { dial.stop(); throw denied(); }
    return dial;
  }

  async *accept(owner: Owner, request: AcceptDeviceSshDialRequest, context: HandlerContext) {
    const dial = this.#get(owner, request.dialId);
    if (dial.accepted) throw denied();
    if (request.refused) { dial.stop(); return; }
    dial.accepted = true;
    context.signal.addEventListener("abort", dial.stop, { once: true });
    try {
      dial.admit(request.targetName);
      yield { ready: true };
      for await (const input of dial.relay) {
        const chunk = input as Buffer;
        for (let offset = 0; offset < chunk.length; offset += 65536) {
          this.#get(owner, request.dialId);
          yield { data: chunk.subarray(offset, offset + 65536) };
        }
      }
    } finally {
      context.signal.removeEventListener("abort", dial.stop);
      dial.stop();
    }
  }

  async write(owner: Owner, request: WriteDeviceSshDialRequest) {
    const dial = this.#get(owner, request.dialId);
    if (!dial.accepted || dial.writing || request.sequence !== dial.sequence + 1n ||
      !request.data.length || request.data.length > 65536) throw new ConnectError("Invalid SSH frame.", Code.InvalidArgument);
    dial.writing = true;
    try {
      await new Promise<void>((resolve, reject) => {
        dial.relay.write(request.data, error => { if (error) reject(error); else resolve(); });
      });
      this.#get(owner, request.dialId);
      dial.sequence = request.sequence;
      return { sequence: request.sequence };
    } catch { dial.stop(); throw denied(); }
    finally { dial.writing = false; }
  }
}
