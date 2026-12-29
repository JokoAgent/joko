import { createHash } from "node:crypto";
import { readdir, readFile, realpath } from "node:fs/promises";
import { join, posix, resolve, win32 } from "node:path";
import { create } from "@bufbuild/protobuf";
import { inspectManagedSubagentRunnerProcess } from "@joko/adapter-pi";
import { DeviceKind, OperationMutationSchema, OperationState, type DevicePeerRouteIdentity } from "@joko/contracts";
import {
  NodeDevicePeerAgentExecutor,
  createNodeDevicePeerAgentRoutePort,
  runNodeDevicePeerAgentRoute,
  type NodeDevicePeerAgentRoutePort,
  type DevicePeerTerminalTransportPort
} from "@joko/device-peer";
import { spawnTerminalHost, terminalEnvironment } from "@joko/tool-terminal";
import { expect } from "vitest";

import type { E2eClients, PairedClient } from "./connect-clients.js";
import { waitFor } from "./fixture.js";
import { submit } from "./operations.js";

// The peer's broker and its session processes can outlive a disconnected
// controller. Retire only processes with the exact fixture executable, private
// root, mode and arguments. Skip exited processes and reject reused PIDs.
export async function stopPeerBroker(home: string) {
  const root = join(home, ".joko", "pi-broker");
  const metadata = async (path: string) => readFile(path, "utf8").then(text => JSON.parse(text), (error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
  const manager = await metadata(join(root, "broker.json"));
  if (!manager) return;
  if (!/^[0-9a-f]{64}$/u.test(manager.sourceHash)) throw new Error("Invalid fixture broker metadata.");
  const executable = await realpath(process.execPath);
  const source = join(root, "broker-" + manager.sourceHash + ".mjs");
  const retire = async (pid: number, matches: (argv: readonly string[]) => boolean) => {
    if (!Number.isSafeInteger(pid) || pid <= 1) throw new Error("Invalid fixture broker PID.");
    const alive = () => { try { process.kill(pid, 0); return true; } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
      throw error;
    } };
    if (!alive()) return;
    const observed = await inspectManagedSubagentRunnerProcess(pid);
    if (!alive()) return;
    if (observed?.executablePath !== executable || observed.argv[0] !== process.execPath || !matches(observed.argv))
      throw new Error("The fixture broker process changed.");
    process.kill(pid, "SIGKILL");
    await waitFor(async () => alive(), running => !running, "private peer broker retirement");
  };
  for (const id of await readdir(join(root, "sessions"))) {
    if (!/^[0-9a-f]{32}$/u.test(id)) continue;
    // A timed-out startup can still own a bootstrap sentinel. The broker
    // retires that process before removing this marker, after writing the
    // owner record. Never tear down its private directory mid-handoff.
    await waitFor(async () => !!(await metadata(join(root, "sessions", id, "bootstrap.json"))),
      pending => !pending, "private peer broker bootstrap retirement", 20_000);
    const record = await metadata(join(root, "sessions", id, "owner.json"));
    if (!record) continue;
    const runtime = join(home, ".joko", "runtime", id, "assets") + (process.platform === "win32" ? "\\" : "/");
    if (record.identity !== id || record.sourceHash !== manager.sourceHash)
      throw new Error("Unexpected private Pi runtime.");
    for (const role of ["child", "owner", "janitor"]) {
      const { pid, commandHash } = record[role];
      await retire(pid, args => createHash("sha256").update(args.join("\0") + "\0").digest("hex") === commandHash
        && (role === "child" ? !!args[1]?.startsWith(runtime) && args[1].endsWith("joko-rpc-launch.mjs")
          : args[1] === source && args[2] === role && args[3] === root && args[4] === id));
    }
  }
  await retire(manager.pid, args => args.length === 4 && args[1] === source && args[2] === "daemon" && args[3] === root);
}

export class RunningPeerAgent {
  readonly #controller: AbortController;
  readonly #settled: Promise<Error | undefined>;
  readonly #observation: PeerRouteObservation;

  private constructor(
    controller: AbortController,
    settled: Promise<Error | undefined>,
    observation: PeerRouteObservation
  ) {
    this.#controller = controller;
    this.#settled = settled;
    this.#observation = observation;
  }

  static async start(input: {
    product: { readonly baseUrl: string; readonly application: { readonly serverId: string } };
    target: PairedClient;
    recentPath: string;
    initialRecentDirectory?: string;
  }): Promise<RunningPeerAgent> {
    const observation: PeerRouteObservation = {
      outbound: [], inbound: [], closed: false,
      terminal: { opened: 0, outputEvents: 0, outputBytes: 0, writes: 0, inputBytes: 0,
        cursorPositionQueries: 0, cursorPositionReplies: 0, exits: 0 }
    };
    const executor = new NodeDevicePeerAgentExecutor({
      recentDirectoriesPath: input.recentPath,
      runtimeExecutables: { node: { executable: resolve(process.execPath) } },
      terminals: terminalPort(observation.terminal)
    });
    if (input.initialRecentDirectory !== undefined) {
      await executor.recordRecentDirectory(await realpath(input.initialRecentDirectory));
    }
    const controller = new AbortController();
    const routePort = createNodeDevicePeerAgentRoutePort();
    const settled = runNodeDevicePeerAgentRoute({
      connection: {
        credentialId: input.target.connectionId,
        deviceId: input.target.deviceId,
        serverId: input.product.application.serverId,
        origin: input.product.baseUrl,
        expectedDeviceKind: DeviceKind.SERVICE
      },
      executor,
      port: observingRoutePort(observation, routePort),
      signal: controller.signal,
      heartbeatIntervalMs: 15_000,
      readDefaultDeviceName: () => "Fixture service host",
      readAuthKey: credentialId => Promise.resolve(
        credentialId === input.target.connectionId ? input.target.authKey : undefined
      ),
      isAuthorityCurrent: candidate => !controller.signal.aborted
        && candidate.credentialId === input.target.connectionId
        && candidate.deviceId === input.target.deviceId
        && candidate.serverId === input.product.application.serverId
        && candidate.origin === input.product.baseUrl
        && candidate.expectedDeviceKind === DeviceKind.SERVICE
    }).then(
      () => undefined,
      (error: unknown) => error instanceof Error ? error : new Error("Device peer agent route failed.")
    );
    return new RunningPeerAgent(controller, settled, observation);
  }

  async stop(): Promise<void> {
    this.#controller.abort();
    const failure = await this.#settled;
    if (failure !== undefined) {
      throw new Error(
        `${failure.message} Route observation: ${JSON.stringify(this.#observation)}.`,
        { cause: failure }
      );
    }
  }

  observation(): PeerRouteObservation {
    return {
      outbound: [...this.#observation.outbound],
      inbound: [...this.#observation.inbound],
      closed: this.#observation.closed,
      terminal: { ...this.#observation.terminal },
      ...(this.#observation.failure === undefined ? {} : { failure: this.#observation.failure })
    };
  }
}

interface PeerRouteObservation {
  readonly outbound: string[];
  readonly inbound: string[];
  closed: boolean;
  failure?: string;
  readonly terminal: PeerTerminalObservation;
}

interface PeerTerminalObservation {
  opened: number;
  lastCommand?: { readonly executable: string; readonly args: readonly string[] };
  outputEvents: number;
  outputBytes: number;
  writes: number;
  inputBytes: number;
  cursorPositionQueries: number;
  cursorPositionReplies: number;
  exits: number;
}

function observingRoutePort(
  observation: PeerRouteObservation,
  base: NodeDevicePeerAgentRoutePort
): NodeDevicePeerAgentRoutePort {
  return {
    readServerId: (origin, signal) => base.readServerId(origin, signal),
    verifyIdentity: (origin, authKey, connection, signal) =>
      base.verifyIdentity(origin, authKey, connection, signal),
    open(origin, authKey, requests, signal) {
      const observedRequests = (async function* () {
        for await (const request of requests) {
          observation.outbound.push(request.payload.case ?? "empty");
          yield request;
        }
      })();
      const responses = base.open(
        origin,
        authKey,
        observedRequests,
        signal
      );
      return (async function* () {
        try {
          for await (const response of responses) {
            const detail = response.payload.case === "retire"
              ? `retire:${response.payload.value.reason}`
              : response.payload.case === "command"
                ? `command:${response.payload.value.action.case ?? "empty"}`
              : response.payload.case ?? "empty";
            observation.inbound.push(detail);
            yield response;
          }
        } catch (error) {
          observation.failure = error instanceof Error
            ? `${error.name}: ${error.message}; cause=${error.cause instanceof Error
              ? `${error.cause.name}: ${error.cause.message}`
              : String(error.cause)}`
            : String(error);
          throw error;
        } finally {
          observation.closed = true;
        }
      })();
    }
  };
}

export async function authorizePeer(controller: PairedClient, target: PairedClient): Promise<void> {
  expect((await submit(controller.clients.operation, controller.connectionId, create(OperationMutationSchema, {
    payload: {
      case: "setDeviceControlTargetEnabled",
      value: { targetDeviceId: target.deviceId, enabled: true }
    }
  }))).state).toBe(OperationState.SUCCEEDED);
  expect((await submit(target.clients.operation, target.connectionId, create(OperationMutationSchema, {
    payload: { case: "setDeviceRemoteControlEnabled", value: { enabled: true } }
  }))).state).toBe(OperationState.SUCCEEDED);
  expect((await submit(target.clients.operation, target.connectionId, create(OperationMutationSchema, {
    payload: {
      case: "setDeviceControllerAllowed",
      value: { controllerDeviceId: controller.deviceId, allowed: true }
    }
  }))).state).toBe(OperationState.SUCCEEDED);
}

export function createPeerTargetMutation(
  backendId: string,
  displayName: string,
  peer: DevicePeerRouteIdentity,
  workspacePath: string,
  createIfMissing: boolean
) {
  return create(OperationMutationSchema, {
    payload: {
      case: "createDevicePeerTarget",
      value: { backendId, displayName, peer, workspacePath, createIfMissing }
    }
  });
}

export async function waitForPeer(clients: E2eClients, targetDeviceId: string) {
  const response = await waitFor(
    () => clients.devicePeer.listDevicePeers({}),
    value => value.peers.some(peer => peer.route?.targetDeviceId === targetDeviceId),
    "live Device peer route",
    15_000
  );
  return response.peers.find(peer => peer.route?.targetDeviceId === targetDeviceId)!;
}

export function requiredRoute(route: DevicePeerRouteIdentity | undefined): DevicePeerRouteIdentity {
  if (route === undefined) throw new Error("Device peer projection returned no route identity.");
  return route;
}

function terminalPort(observation: PeerTerminalObservation): DevicePeerTerminalTransportPort {
  const environment = Object.freeze(terminalEnvironment(process.env));
  const port: DevicePeerTerminalTransportPort = {
    async open(request) {
      const terminal = await spawnTerminalHost(request.executable, [...request.args], {
      cwd: request.cwd,
      cols: request.cols,
      rows: request.rows,
      env: environment
      }, request.signal);
      observation.opened += 1;
      observation.lastCommand = { executable: (process.platform === "win32" ? win32 : posix).basename(request.executable).toLowerCase(),
        args: [...request.args] };
      let queryTail = "";
      return {
        pid: terminal.pid,
        onData: listener => terminal.onData((data) => {
          observation.outputEvents += 1;
          observation.outputBytes += Buffer.byteLength(data);
          const query = queryTail + data;
          observation.cursorPositionQueries += query.split("\u001b[6n").length - 1;
          queryTail = query.slice(-3);
          listener(data);
        }),
        onExit: listener => terminal.onExit((event) => { observation.exits += 1; listener(event); }),
        write: async data => {
          observation.writes += 1;
          observation.inputBytes += Buffer.byteLength(data);
          observation.cursorPositionReplies += [...data.matchAll(/\u001b\[[0-9]+;[0-9]+R/gu)].length;
          await terminal.write(data);
        },
        resize: async (cols, rows) => { await terminal.resize(cols, rows); },
        kill: async () => { await terminal.kill(); },
        pause: () => terminal.pause(),
        resume: () => terminal.resume()
      };
    }
  };
  return Object.freeze(port);
}
