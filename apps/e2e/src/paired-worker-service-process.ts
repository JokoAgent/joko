import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DeviceKind } from "@joko/contracts";
import { startServiceDevicePeerAgent } from "@joko/orchestrator";
import { makeWindowsDirectoryPrivate, writePrivateFixture } from "@joko/testkit";
import { createE2eClients, type PairedClient } from "./connect-clients.js";
import { REAL_PI_MODEL_ID, REAL_PI_PROVIDER_ID, RealPiSystemFixture, type RealPiProviderResponder } from "./real-pi-fixture.js";

export async function allowWorkerModel(operator: PairedClient, selection = { providerId: REAL_PI_PROVIDER_ID, modelId: REAL_PI_MODEL_ID }) {
  const settings = operator.clients.hostedAgent, model = { backendId: "pi", providerId: selection.providerId };
  let revision = (await settings.getHostedAgentSettings({})).settings!.revision;
  revision = (await settings.updateHostedAgentSettings({ expectedRevision: revision, update: { case: "remoteControl", value: { enabled: true } } })).settings!.revision;
  revision = (await settings.updateHostedAgentSettings({ expectedRevision: revision, update: { case: "provider", value: { ...model, enabled: true } } })).settings!.revision;
  await settings.updateHostedAgentSettings({ expectedRevision: revision, update: { case: "modelAccess", value: { ...model, access: { modelIds: [selection.modelId] } } } });
}

type Role = "execution" | "model";
type Credential = Omit<PairedClient, "clients">;
interface Route extends Credential { origin: string; serverId: string; }
interface ServiceLocation { rootDirectory: string; providerPort: number; origin: string; serverId: string; }
interface Ready extends ServiceLocation { marker: string; selectedDirectory: string; owner: Credential; peer: Credential; }
type Metric = "count" | "hosted-slots" | "confirmed-closes";
type Command = { op: "start" | "disconnect" | "release-receipt" | "close" | "stop-for-restart" | Metric } | { op: "connect"; route: Route }
  | { op: "reopen"; location: ServiceLocation; route: Route };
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
  const launch = () => spawn(process.execPath, ["--import", import.meta.resolve("tsx"), fileURLToPath(new URL("./paired-worker-service-process.ts", import.meta.url)), "paired-worker-service-" + role], {
    windowsHide: true, stdio: ["ignore", "ignore", "inherit", "ipc"]
  });
  let child = launch(), lastRoute: Route | undefined;
  try {
    const ready = await command(child, { op: "start" });
    if (!ready || typeof ready === "number") throw new Error("Missing isolated service fixture.");
    const actor = (credential: Credential): PairedClient => ({ ...credential, clients: createE2eClients(ready.origin, credential.authKey, 60_000) });
    const metric = async (op: Metric) => {
      const result = await command(child, { op });
      if (typeof result !== "number") throw new Error("The service returned no " + op + " count.");
      return result;
    };
    return { get pid() { return child.pid; }, origin: ready.origin, serverId: ready.serverId, marker: ready.marker, selectedDirectory: ready.selectedDirectory,
      owner: actor(ready.owner), peer: actor(ready.peer),
      connect: async (origin: string, serverId: string, { authKey, connectionId, deviceId }: PairedClient) => {
        const route = { origin, serverId, authKey, connectionId, deviceId }; await command(child, { op: "connect", route }); lastRoute = route;
      },
      disconnect: () => command(child, { op: "disconnect" }), releaseReceipt: () => command(child, { op: "release-receipt" }),
      restart: async (mode: "crash" | "orderly" = "crash") => {
        if (role !== "execution" || !lastRoute) throw new Error("Missing the execution service's original Device route.");
        if (mode === "orderly") await command(child, { op: "stop-for-restart" });
        await new Promise<void>((resolve, reject) => {
          child.once("exit", () => resolve()); child.once("error", reject);
          if (mode === "orderly") child.disconnect();
          else if (!child.kill("SIGKILL")) reject(new Error("Could not terminate the execution service fixture."));
        });
        child = launch();
        const { rootDirectory, providerPort, origin, serverId } = ready;
        await command(child, { op: "reopen", location: { rootDirectory, providerPort, origin, serverId }, route: lastRoute });
      },
      count: () => metric("count"), hostedSlots: () => metric("hosted-slots"), confirmedCloses: () => metric("confirmed-closes"),
      close: async () => {
        try { if (child.connected) await command(child, { op: "close" }); }
        finally { if (child.connected) child.disconnect(); }
      }
    };
  } catch (error) { if (child.connected) child.disconnect(); throw error; }
}

const respondOnModel: RealPiProviderResponder = ({ request }) => {
  const messages = request.body["messages"] as Array<{ role: string; content: unknown }>;
  const latest = JSON.stringify(messages.findLast(message => message.role === "user")?.content ?? "");
  if (latest.includes("Review SDK evidence") && latest.includes("Original SDK task context")
      && latest.includes("Review room") && latest.includes("board-42")) return { kind: "text", text: "SDK task finished" };
  const workerId = /Worker \((worker-[a-f0-9]{64})\)/u.exec(JSON.stringify(messages))?.[1];
  if (!workerId) return { kind: "text", text: "No paired Worker assignment." };
  if (latest.includes("Confirm the orderly restart.")) {
    return { kind: "text", text: "Confirmed the original native Worker after orderly restart." };
  }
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
  let confirmedCloses = 0;
  let release!: () => void;
  const responseGate = new Promise<void>(resolve => { release = resolve; });
  const credential = ({ authKey, connectionId, deviceId }: PairedClient): Credential => ({ authKey, connectionId, deviceId });
  async function close() { release(); try { await agent?.close(); } finally { await fixture?.close({ removeRoot: true }); } }
  async function act(request: Command): Promise<Ready | number | undefined> {
    if (request.op === "start") {
      fixture = await RealPiSystemFixture.start({ enableInternalServer: true, ...(role === "model" ? { providerResponder: respondOnModel } : {}) });
      const marker = role + "-project-" + randomUUID();
      const selectedDirectory = join(await realpath(fixture.workspaceDirectory), "selected");
      await mkdir(selectedDirectory);
      await writeFile(join(selectedDirectory, "proof.txt"), marker);
      await writeFile(join(fixture.workspaceDirectory, "proof.txt"), "unselected-root-" + role);
      if (role === "execution") {
        const owner = fixture.application.pairedWorkerExecution!, apply = owner.execute.bind(owner);
        owner.execute = async (...args) => { const receipt = await apply(...args); if (args[2].operationId === "three-node-open") await responseGate; return receipt; };
      } else {
        const owner = fixture.application.hostedAgents!.host, closeOriginal = owner.close.bind(owner);
        owner.close = async (...args) => { await closeOriginal(...args); confirmedCloses++; };
      }
      const owner = await fixture.pair(role + " operator", DeviceKind.DESKTOP), peer = await fixture.pair(role + " service peer", DeviceKind.SERVICE);
      return { rootDirectory: fixture.rootDirectory, providerPort: fixture.providerPort, origin: fixture.baseUrl, serverId: fixture.application.serverId,
        marker, selectedDirectory, owner: credential(owner), peer: credential(peer) };
    }
    if (request.op === "reopen") {
      if (role !== "execution" || fixture) throw new Error("The executing service must reopen from its original directory.");
      const { rootDirectory, providerPort, origin, serverId } = request.location;
      fixture = await RealPiSystemFixture.start({ rootDirectory, persistedProviderPort: providerPort, port: Number(new URL(origin).port), enableInternalServer: true });
      if (fixture.application.serverId !== serverId || fixture.baseUrl !== origin) throw new Error("The executing service identity changed.");
      pairedRoute = request.route; return;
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
    else if (request.op === "stop-for-restart") {
      if (role !== "execution") throw new Error("Only the execution service can restart here.");
      await fixture.close({ removeRoot: false });
    }
    else if (request.op === "release-receipt") release();
    else if (request.op === "count") return fixture.providerRequests.length;
    else if (request.op === "confirmed-closes") return confirmedCloses;
    else if (request.op === "hosted-slots") return fixture.application.hostedAgents!.slots.summary().total;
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
