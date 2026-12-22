import { createConnection, type Socket } from "node:net";
import { Duplex } from "node:stream";
import { createClient, type Transport } from "@connectrpc/connect";
import { createConnectTransport, endpointOrigin, normalizeEndpointPublicKey } from "@joko/connection-transport/node";
import { ConnectionService, DeviceSshService, type DeviceSshTunnelRoute } from "@joko/contracts";
import { AgentAuthConnectorFailure } from "@joko/remote-ssh";

import { DeviceSshDials, type SshDial } from "./device-ssh-dials.js";

const failed = () => new AgentAuthConnectorFailure("CONNECTION_FAILED");
const validToken = (value: string) => /^[A-Za-z0-9_-]{43}$/u.test(value);

export async function openPairedSshStream(transport: Transport, serverId: string, ticket: string, parent: AbortSignal): Promise<Duplex> {
  parent.throwIfAborted();
  const stop = new AbortController();
  const signal = AbortSignal.any([parent, stop.signal]);
  const client = createClient(DeviceSshService, transport);
  try {
    const identity = await createClient(ConnectionService, transport).getServerInfo({}, { signal, timeoutMs: 5000 });
    if (!serverId || identity.server?.serverId !== serverId || !validToken(ticket)) throw failed();
    const events = client.openDeviceSshTunnel({ ticket }, { signal })[Symbol.asyncIterator]();
    const first = await events.next();
    if (first.done || first.value.event.case !== "streamToken" || !validToken(first.value.event.value)) throw failed();
    const streamToken = first.value.event.value;
    let sequence = 0n, reading = false;
    const stream = new Duplex({
      read() {
        if (reading) return;
        reading = true;
        void (async () => {
          try {
            while (!stream.destroyed) {
              const next = await events.next();
              if (next.done) { stream.push(null); return; }
              const { event } = next.value;
              if (event.case !== "data" || !event.value.length || event.value.length > 65536) throw failed();
              if (!stream.push(Buffer.from(event.value))) return;
            }
          } finally { reading = false; }
        })().catch(() => stream.destroy(failed()));
      },
      write(chunk: Buffer, _encoding, done) {
        void (async () => {
          for (let offset = 0; offset < chunk.length; offset += 65536) {
            const response = await client.writeDeviceSshTunnel({ streamToken, sequence: ++sequence,
              data: chunk.subarray(offset, offset + 65536) }, { signal, timeoutMs: 15_000 });
            if (response.sequence !== sequence) throw failed();
          }
        })().then(() => done(), () => done(failed()));
      },
      final(done) { stop.abort(); done(); },
      destroy(error, done) { stop.abort(); void events.return?.().catch(() => undefined); done(error); }
    });
    stream.on("error", () => {});
    return stream;
  } catch {
    stop.abort();
    throw failed();
  }
}

function dial(host: string, port: number, signal: AbortSignal): Promise<Socket | undefined> {
  return new Promise(resolve => {
    const socket = createConnection({ host, port, signal });
    const timer = setTimeout(() => socket.destroy(), 2500);
    socket.on("error", () => {});
    socket.once("close", () => { clearTimeout(timer); resolve(undefined); });
    socket.once("connect", () => { clearTimeout(timer); resolve(socket); });
  });
}

interface Route {
  readonly revision: bigint;
  readonly serverId: string;
  readonly ticket: string;
  readonly transport: Transport;
  readonly expires: number;
}

/** One-shot routes are never serialized to host metadata, logs or credentials. */
export class DeviceSshTunnelRoutes {
  readonly dials = new DeviceSshDials();
  readonly #routes = new Map<string, Route>();

  set(key: string, revision: bigint, serverId: string, route?: DeviceSshTunnelRoute): void {
    this.#routes.delete(key);
    if (!route) return;
    if (!validToken(route.ticket)) throw failed();
    const origin = endpointOrigin(route.origin);
    const endpointPublicKey = normalizeEndpointPublicKey(route.endpointPublicKey);
    const transport = createConnectTransport({ baseUrl: origin, endpointPublicKey, httpVersion: "1.1",
      useBinaryFormat: true, readMaxBytes: 128 * 1024, writeMaxBytes: 128 * 1024 });
    const issued = { revision, serverId, ticket: route.ticket, transport, expires: Date.now() + 60_000 };
    this.#routes.set(key, issued);
    const expiry = setTimeout(() => {
      if (this.#routes.get(key) === issued) this.#routes.delete(key);
    }, 60_000);
    expiry.unref();
  }

  close(): void { this.#routes.clear(); this.dials.close(); }

  async take(key: string, revision: bigint, hostname: string, port: number, signal: AbortSignal,
    renewal?: { spec: SshDial; check: () => void; remember?: (name: string) => void }): Promise<Duplex | undefined> {
    const route = this.#routes.get(key);
    const onlyTunnel = /^device-[a-f0-9]{24}\.invalid$/u.test(hostname);
    const issued = route && route.revision === revision && route.expires > Date.now() ? route : undefined;
    if (!issued && !renewal) {
      if (onlyTunnel) throw failed();
      return undefined;
    }
    if (issued) this.#routes.delete(key);
    signal.throwIfAborted();
    if (!onlyTunnel) {
      // Only a TCP connection failure can fall back. The SSH handshake runs
      // exactly once against the reviewed host pin on the chosen stream.
      const direct = await dial(hostname, port, signal);
      if (direct) return direct;
    }
    if (issued) return openPairedSshStream(issued.transport, issued.serverId, issued.ticket, signal);
    if (!renewal) throw failed();
    return this.dials.open(renewal.spec, signal, renewal.check, renewal.remember);
  }
}
