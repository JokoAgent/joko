import { EventEmitter, once } from "node:events";
import { createServer } from "node:http";
import { PassThrough, Writable } from "node:stream";
import { pathToFileURL } from "node:url";
import { expect, it, vi } from "vitest";
import { openHostedCodexHttp, parseHostedCodexHttpRequest } from "./hosted-agent-codex-http.js";
import { HostedAgentCodexExecServerRelay } from "./hosted-agent-codex-relay.js";
import { ExecutorWorkspace } from "./hosted-agent-workspace.js";

it("sends a Source-authorized HTTP request to the vetted address using the original HTTP authority", async () => {
  const seen: { host?: string; method?: string; path?: string; text?: string } = {};
  const server = createServer((request, response) => {
    Object.assign(seen, { host: request.headers.host, method: request.method, path: request.url, text: "" });
    request.setEncoding("utf8").on("data", text => { seen.text += text; });
    request.on("end", () => {
      response.writeHead(201, { "set-cookie": ["sample=one", "sample=two"] });
      response.end("stored");
    });
  });
  const listening = once(server, "listening");
  server.listen(0, "127.0.0.1");
  await listening;
  try {
    const port = (server.address() as { port: number }).port;
    const request = parseHostedCodexHttpRequest({ method: "POST", url: `http://fixture.test:${port}/records?q=last`,
      headers: [{ name: "content-type", value: "text/plain" }], requestId: "store-record",
      bodyBase64: Buffer.from("approved payload").toString("base64"), streamResponse: true, timeoutMs: 2000 });
    const authorize = vi.fn(async () => () => undefined);
    const lookup = vi.fn(async () => ["127.0.0.1"]);
    const signal = new AbortController().signal;
    const response = await openHostedCodexHttp(request, signal, { authorize, lookup });
    try {
      const body: Uint8Array[] = [];
      for await (const chunk of response.body) body.push(chunk);
      expect(response.status).toBe(201);
      expect(response.headers.filter(({ name }) => name === "set-cookie")).toEqual([
        { name: "set-cookie", value: "sample=one" }, { name: "set-cookie", value: "sample=two" }
      ]);
      expect(Buffer.concat(body).toString()).toBe("stored");
      expect(seen).toEqual({ host: `fixture.test:${port}`, method: "POST", path: "/records?q=last", text: "approved payload" });
      expect(lookup).toHaveBeenCalledExactlyOnceWith("fixture.test");
      expect(authorize).toHaveBeenCalledExactlyOnceWith(request, ["127.0.0.1"], signal);
    } finally { await response.close(); }
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
});

it("returns Codex HTTP frames from the Source and constrains native managed proxy dialing", async () => {
  const child = new ProcessFixture();
  const closeHttp = vi.fn(async () => undefined);
  const relay = new HostedAgentCodexExecServerRelay({
    cwd: process.cwd(), workspace: new ExecutorWorkspace({ workingDir: process.cwd() }),
    sessionId: "owned-session", codexExecutable: "fixture", identityPaths: true, openProcess: async () => child,
    assertCurrent: () => undefined, authorize: async () => () => undefined,
    openHostedHttp: async () => ({ status: 200, headers: [{ name: "content-type", value: "text/plain" }],
      body: (async function* () { yield Buffer.from("answer"); })(), assertCurrent: () => undefined, close: closeHttp }),
  });
  const signal = new AbortController().signal;
  let counter = 0;
  const send = async (kind: "open" | "message" | "poll", data?: object) => relay.execute({
    format: 1, operation: "codex.exec_server", callId: "route", requestId: `request-${++counter}`,
    payload: { kind, connectionId: "route", ...(data === undefined ? {} : { data: JSON.stringify(data) }) },
  }, signal);
  try {
    await send("open");
    await send("message", { id: 1, method: "http/request", params: {
      method: "GET", url: "https://fixture.test/data", requestId: "body", streamResponse: true
    } });
    const frames: unknown[] = [];
    while (frames.length < 3) {
      const output = await send("poll");
      frames.push(...(output.messages as string[]).map(frame => JSON.parse(frame)));
    }
    expect(frames).toEqual([
      { id: 1, result: { status: 200, headers: [{ name: "content-type", value: "text/plain" }], bodyBase64: "" } },
      { method: "http/request/bodyDelta", params: { requestId: "body", seq: 1, deltaBase64: "YW5zd2Vy", done: false } },
      { method: "http/request/bodyDelta", params: { requestId: "body", seq: 2, deltaBase64: "", done: true } }
    ]);
    expect(closeHttp).toHaveBeenCalledOnce();
    expect(child.messages).toEqual([]);
    await send("message", { id: 2, method: "process/start", params: {
      processId: "process", argv: ["pwd"], cwd: pathToFileURL(process.cwd()).href,
      networkProxy: { proxy: { enabled: true, allowLocalBinding: true, allowUpstreamProxy: true } },
    } });
    expect(child.messages).toEqual([expect.objectContaining({ params: expect.objectContaining({
      networkProxy: { proxy: { enabled: true, allowLocalBinding: false, allowUpstreamProxy: false } },
    }) })]);
  } finally { await relay.close(); }
});

class ProcessFixture extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly messages: unknown[] = [];
  readonly stdin = new Writable({ write: (data, _encoding, done) => {
    this.messages.push(JSON.parse(data.toString()));
    done();
  } });
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  kill(): boolean {
    this.signalCode = "SIGTERM";
    this.emit("exit", null, this.signalCode);
    return true;
  }
}
