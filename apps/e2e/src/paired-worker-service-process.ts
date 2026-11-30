import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DeviceKind } from "@joko/contracts";
import { startServiceDevicePeerAgent } from "@joko/orchestrator";
import { makeWindowsDirectoryPrivate, writePrivateFixture } from "@joko/testkit";
import { createE2eClients, type PairedClient } from "./connect-clients.js";
import { RealPiSystemFixture, type RealPiProviderResponder } from "./real-pi-fixture.js";

type Role = "execution" | "model";
type Credential = Omit<PairedClient, "clients">;
interface Route extends Credential { origin: string; serverId: string; }
interface Ready { pid: number; origin: string; serverId: string; marker: string; owner: Credential; peer: Credential; }
type Command = { op: "start" | "disconnect" | "release-receipt" | "count" | "close" } | { op: "connect"; route: Route };
interface Reply { id: string; value?: Ready | number; error?: string; }

function command(child: ChildProcess, request: Command): Promise<Ready | number | undefined> {
  const id = randomUUID();
  return new Promise((resolve, reject) => {
    const cleanup = () => { child.off("message", read); child.off("exit", ended); child.off("error", failed); };
    const failed = (error: Error) => { cleanup(); reject(error); };
    const ended = (code: number | null) => failed(new Error("Service fixture exited during " + request.op + " (" + code + ")."));
    const read = (message: Reply) => {
      if (message.id !== id) return;
      cleanup(); if (message.error) reject(new Error(message.error)); else resolve(message.value);
    };
    child.on("message", read); child.once("exit", ended); child.once("error", failed);
    child.send({ ...request, id }, error => { if (error) failed(error); });
  });
}

export async function startPairedWorkerService(role: Role) {
  const child = spawn(process.execPath, ["--import", import.meta.resolve("tsx"), fileURLToPath(new URL("./paired-worker-service-process.ts", import.meta.url)), "paired-worker-service-" + role], {
    windowsHide: true, stdio: ["ignore", "ignore", "inherit", "ipc"]
  });
  try {
    const ready = await command(child, { op: "start" });
    if (!ready || typeof ready === "number") throw new Error("Missing isolated service fixture.");
    const actor = (credential: Credential): PairedClient => ({ ...credential, clients: createE2eClients(ready.origin, credential.authKey, 60_000) });
    return { pid: ready.pid, origin: ready.origin, serverId: ready.serverId, marker: ready.marker, owner: actor(ready.owner), peer: actor(ready.peer),
      connect: (origin: string, serverId: string, { authKey, connectionId, deviceId }: PairedClient) => command(child, {
        op: "connect", route: { origin, serverId, authKey, connectionId, deviceId } }),
      disconnect: () => command(child, { op: "disconnect" }), releaseReceipt: () => command(child, { op: "release-receipt" }),
      count: () => command(child, { op: "count" }), close: async () => {
        try { if (child.connected) await command(child, { op: "close" }); }
        finally { if (child.connected) child.disconnect(); }
      }
    };
  } catch (error) { if (child.connected) child.disconnect(); throw error; }
}

const respondOnModel: RealPiProviderResponder = ({ request }) => {
  const messages = request.body["messages"] as Array<{ role: string; content: unknown }>;
  const workerId = /Worker \((worker-[a-f0-9]{64})\)/u.exec(JSON.stringify(messages))?.[1];
  if (!workerId) return { kind: "text", text: "No paired Worker assignment." };
  const turn = messages.slice(messages.map(message => message.role).lastIndexOf("user") + 1).filter(message => message.role === "tool");
  if (!turn.length) return { kind: "tool", name: "read", arguments: { path: "proof.txt" }, callId: "read-project" };
  if (turn.length === 1) return { kind: "tool", name: "mcp__joko_collaboration__call_tool", arguments: { name: "lead_status", args: { worker_id: workerId } }, callId: "read-lead" };
  if (turn.length === 2) return { kind: "tool", name: "mcp__joko_collaboration__send_to_lead", arguments: {
    worker_id: workerId, message: "MODEL_VERIFIED " + JSON.stringify(turn.map(result => result.content)).slice(0, 12_000) }, callId: "report-to-lead" };
  return { kind: "text", text: "Original assignment complete." };
};

async function serve(role: Role) {
  let fixture: RealPiSystemFixture | undefined, agent: Awaited<ReturnType<typeof startServiceDevicePeerAgent>> | undefined;
  let pairedRoute: Route | undefined;
  let release!: () => void;
  const responseGate = new Promise<void>(resolve => { release = resolve; });
  const credential = ({ authKey, connectionId, deviceId }: PairedClient): Credential => ({ authKey, connectionId, deviceId });
  async function close() { release(); try { await agent?.close(); } finally { await fixture?.close(); } }
  async function act(request: Command): Promise<Ready | number | undefined> {
    if (request.op === "start") {
      fixture = await RealPiSystemFixture.start({ enableInternalServer: true, ...(role === "model" ? { providerResponder: respondOnModel } : {}) });
      const marker = role + "-project-" + randomUUID(); await writeFile(join(fixture.workspaceDirectory, "proof.txt"), marker);
      if (role === "execution") {
        const owner = fixture.application.pairedWorkerExecution!, apply = owner.execute.bind(owner);
        owner.execute = async (...args) => { const receipt = await apply(...args); if (args[2].operationId === "three-node-open") await responseGate; return receipt; };
      }
      const owner = await fixture.pair(role + " operator", DeviceKind.DESKTOP), peer = await fixture.pair(role + " service peer", DeviceKind.SERVICE);
      return { pid: process.pid, origin: fixture.baseUrl, serverId: fixture.application.serverId, marker, owner: credential(owner), peer: credential(peer) };
    }
    if (!fixture) throw new Error("Service fixture has not started.");
    if (request.op === "connect") {
      const route = request.route, directory = join(await realpath(fixture.rootDirectory), "agent");
      await mkdir(directory, { recursive: true, mode: 0o700 });
      if (process.platform === "win32") await makeWindowsDirectoryPrivate(directory);
      const credentialPath = join(directory, "credential");
      if (!pairedRoute) { await writePrivateFixture(credentialPath, route.authKey); pairedRoute = route; }
      else if (pairedRoute.connectionId !== route.connectionId || pairedRoute.deviceId !== route.deviceId || pairedRoute.serverId !== route.serverId
        || pairedRoute.origin !== route.origin || pairedRoute.authKey !== route.authKey) throw new Error("Cannot replace the original service fixture route.");
      agent = await startServiceDevicePeerAgent(fixture.application, { controllerOrigin: route.origin, controllerServerId: route.serverId, connectionId: route.connectionId,
        deviceId: route.deviceId, stateDirectory: directory, credentialPath });
    } else if (request.op === "disconnect") { await agent?.close(); agent = undefined; }
    else if (request.op === "release-receipt") release();
    else if (request.op === "count") return fixture.providerRequests.length;
    else await close();
  }
  process.on("message", (request: Command & { id: string }) => {
    void act(request).then(value => process.send?.({ id: request.id, value }), (error: unknown) =>
      process.send?.({ id: request.id, error: role + " " + request.op + ": " + (error instanceof AggregateError
        ? [error.message, ...error.errors.map((cause: unknown) => cause instanceof Error ? cause.message : "unknown failure")].join(" / ")
        : error instanceof Error ? error.message : "Service fixture failed.") }));
  });
  process.once("disconnect", () => { void close().catch(() => { process.exitCode = 1; }); });
}

const mode = process.argv[2];
if (process.send && (mode === "paired-worker-service-execution" || mode === "paired-worker-service-model")) {
  await serve(mode === "paired-worker-service-execution" ? "execution" : "model");
}
