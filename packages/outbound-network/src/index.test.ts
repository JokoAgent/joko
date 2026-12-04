import { once } from "node:events";
import { createServer, type Socket } from "node:net";

import { afterEach, describe, expect, it } from "vitest";

import { connectSocks5Tunnel } from "./index.js";

const servers: Array<ReturnType<typeof createServer>> = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
});

describe("SOCKS5 dispatcher", () => {
  it("delegates destination DNS to the proxy using a domain CONNECT request", async () => {
    let requestedHost = "";
    let requestedPort = 0;
    const server = createServer((socket) => acceptAnonymousTunnel(socket, (host, port) => {
      requestedHost = host;
      requestedPort = port;
    }));
    servers.push(server);
    const port = await listen(server);

    const socket = await connectSocks5Tunnel(
      `socks5://127.0.0.1:${port}`,
      "remote-dns-only.example",
      443
    );
    socket.destroy();

    expect(requestedHost).toBe("remote-dns-only.example");
    expect(requestedPort).toBe(443);
  });

  it("never includes explicit SOCKS credentials in transport errors", async () => {
    const server = createServer((socket) => {
      socket.once("data", () => {
        socket.write(Buffer.from([0x05, 0x02]));
        socket.once("data", () => socket.write(Buffer.from([0x01, 0x01])));
      });
    });
    servers.push(server);
    const port = await listen(server);

    const failure = await connectSocks5Tunnel(
      `socks5://proxy-user:proxy-secret@127.0.0.1:${port}`,
      "remote-dns-only.example",
      443
    ).catch((error: unknown) => error);

    expect(String(failure)).toContain(`socks5://127.0.0.1:${port}`);
    expect(String(failure)).not.toContain("proxy-user");
    expect(String(failure)).not.toContain("proxy-secret");
  });

  it("preserves application data received with the final handshake reply", async () => {
    const server = createServer(socket => acceptAnonymousTunnel(socket, () => {}, Buffer.from("ready")));
    servers.push(server);
    const port = await listen(server);
    const socket = await connectSocks5Tunnel(`socks5://127.0.0.1:${port}`, "fixture.example", 443);
    try {
      const [data] = await once(socket, "data");
      expect(data.toString()).toBe("ready");
    } finally { socket.destroy(); }
  });

  it("closes a pending tunnel before the proxy selects its authentication method", async () => {
    let receivedGreeting!: () => void, observedClose!: () => void;
    const greeting = new Promise<void>(resolve => { receivedGreeting = resolve; });
    const closed = new Promise<void>(resolve => { observedClose = resolve; });
    const server = createServer(socket => {
      socket.once("data", () => receivedGreeting());
      socket.once("close", observedClose);
    });
    servers.push(server);
    const port = await listen(server);
    const cancellation = new AbortController();
    const connection = connectSocks5Tunnel(`socks5://127.0.0.1:${port}`, "fixture.example", 443, cancellation.signal);
    await greeting;
    const cancelled = expect(connection).rejects.toMatchObject({ name: "AbortError" });
    cancellation.abort();
    await cancelled;
    await closed;
  });
});

function acceptAnonymousTunnel(
  socket: Socket,
  onRequest: (hostname: string, port: number) => void,
  applicationData = Buffer.alloc(0)
): void {
  socket.once("data", () => {
    socket.write(Buffer.from([0x05, 0x00]));
    socket.once("data", (request: Buffer) => {
      const domainLength = request[4] ?? 0;
      onRequest(
        request.subarray(5, 5 + domainLength).toString("utf8"),
        request.readUInt16BE(5 + domainLength)
      );
      socket.write(Buffer.concat([Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]), applicationData]));
    });
  });
}

function listen(server: ReturnType<typeof createServer>): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      const address = server.address();
      if (typeof address === "object" && address !== null) resolve(address.port);
      else reject(new Error("SOCKS5 test server did not bind."));
    });
  });
}
