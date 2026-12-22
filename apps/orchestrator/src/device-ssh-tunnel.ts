import { randomBytes } from "node:crypto";
import { createConnection, type Socket } from "node:net";
import { Code, ConnectError, type HandlerContext } from "@connectrpc/connect";
import type { OpenDeviceSshTunnelRequest, WriteDeviceSshTunnelRequest } from "@joko/contracts";

const MAX_FRAME = 64 * 1024;
const token = () => randomBytes(32).toString("base64url");
const denied = () => new ConnectError("The paired SSH route has retired.", Code.PermissionDenied);

interface Authorization {
  readonly connectionId: string;
  readonly port: number;
  readonly check: () => void;
  readonly verifyEndpoint: () => Promise<void>;
}
interface Active {
  readonly authority: Authorization;
  readonly socket: Socket;
  readonly expires: number;
  sequence: bigint;
  writing: boolean;
}

/** Target Desktop only. A single-use capability admits one SSH connection
 * to the locally configured daemon, never a caller-selected TCP destination. */
export class DeviceSshTunnels {
  readonly #pending = new Map<string, { authority: Authorization; expires: number }>();
  readonly #active = new Map<string, Active>();
  #closed = false;

  constructor(private readonly now = Date.now) {}

  issue(authority: Authorization) {
    this.reconcile();
    authority.check();
    if (this.#closed) throw denied();
    if (this.#pending.size >= 64) throw new ConnectError("Too many pending SSH routes.", Code.ResourceExhausted);
    const ticket = token();
    this.#pending.set(ticket, { authority, expires: this.now() + 60_000 });
    return { ticket };
  }

  reconcile(): void {
    for (const [ticket, pending] of this.#pending) {
      try {
        if (this.#closed || pending.expires <= this.now()) throw denied();
        pending.authority.check();
      } catch { this.#pending.delete(ticket); }
    }
    for (const [id, stream] of this.#active) {
      try { this.#check(stream); }
      catch { this.#active.delete(id); stream.socket.destroy(); }
    }
  }

  close(): void {
    this.#closed = true;
    this.reconcile();
  }

  #check(stream: Active) {
    if (this.#closed || stream.socket.destroyed || stream.expires <= this.now()) throw denied();
    stream.authority.check();
  }

  async *open({ ticket }: OpenDeviceSshTunnelRequest, context: HandlerContext) {
    const pending = this.#pending.get(ticket);
    this.#pending.delete(ticket);
    if (!pending || this.#closed || pending.expires <= this.now()) throw denied();
    const { authority } = pending;
    authority.check();
    await authority.verifyEndpoint();
    context.signal.throwIfAborted();
    if (this.#closed || pending.expires <= this.now()) throw denied();
    authority.check();
    if (this.#active.size >= 32 || [...this.#active.values()].filter(item =>
      item.authority.connectionId === authority.connectionId).length >= 8) {
      throw new ConnectError("Too many active SSH routes.", Code.ResourceExhausted);
    }
    const socket = createConnection({ host: "127.0.0.1", port: authority.port });
    const id = token();
    const stream: Active = { authority, socket, sequence: 0n, writing: false, expires: this.now() + 24 * 60 * 60_000 };
    this.#active.set(id, stream);
    const stop = () => { this.#active.delete(id); socket.destroy(); };
    context.signal.addEventListener("abort", stop, { once: true });
    socket.setTimeout(10_000, stop);
    const interval = setInterval(() => { try { this.#check(stream); } catch { stop(); } }, 15_000);
    interval.unref();
    try {
      let prefix: Buffer | undefined = Buffer.alloc(0);
      for await (const input of socket) {
        this.#check(stream);
        let chunk = input as Buffer;
        if (prefix) {
          prefix = Buffer.concat([prefix, chunk]);
          const end = prefix.indexOf(10);
          if (end < 0 && prefix.length < 256) continue;
          if (end < 0 || end >= 256 || !/^SSH-(?:2\.0|1\.99)-[^\r\n]+\r?$/u.test(prefix.toString("latin1", 0, end))) throw denied();
          chunk = prefix;
          prefix = undefined;
          socket.setTimeout(90_000);
          yield { event: { case: "streamToken" as const, value: id } };
        }
        for (let offset = 0; offset < chunk.length; offset += MAX_FRAME) {
          this.#check(stream);
          yield { event: { case: "data" as const, value: chunk.subarray(offset, offset + MAX_FRAME) } };
        }
      }
    } catch (error) {
      if (error instanceof ConnectError) throw error;
      throw new ConnectError("The local SSH service disconnected.", Code.Unavailable);
    } finally {
      clearInterval(interval);
      context.signal.removeEventListener("abort", stop);
      stop();
    }
  }

  async write(request: WriteDeviceSshTunnelRequest, context: HandlerContext) {
    const stream = this.#active.get(request.streamToken);
    if (!stream) throw denied();
    this.#check(stream);
    context.signal.throwIfAborted();
    if (stream.writing || request.sequence !== stream.sequence + 1n || !request.data.length || request.data.length > MAX_FRAME) {
      throw new ConnectError("Invalid SSH data frame.", Code.InvalidArgument);
    }
    stream.writing = true;
    try {
      await new Promise<void>((resolve, reject) => {
        stream.socket.write(request.data, error => { if (error) reject(error); else resolve(); });
      });
      this.#check(stream);
      stream.sequence = request.sequence;
      return { sequence: stream.sequence };
    } catch {
      stream.socket.destroy();
      throw new ConnectError("The SSH stream closed before acknowledgement.", Code.Unavailable);
    } finally { stream.writing = false; }
  }
}
